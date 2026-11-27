// P2P 媒体拉取(页面侧)。RTCPeerConnection 在 Service Worker 里不存在(Chromium 实测 undefined),
// 所以 WebRTC 端点放在信息流页面:后台把远端媒体经 DataChannel 拉下来,塞进 CacheStorage,
// 之后同一文件的 HTTP 请求由 Service Worker 从缓存直接给,不再碰服务器带宽。
//
// 策略:观看永远是 HTTP 先行(不等 P2P),P2P 是后台加速器;
// 用户感知 = 首次和原来一样,之后越来越快;服务器出站 = 每个文件至多一次(缓存命中后归零)。
//
// 协议(与 media-peer 对等):
// - 信令:POST api/rtc/offer(非 trickle,candidate 全在 SDP 里一次交换)
// - 数据:DataChannel 'media' 发 {type:'get-file', hash} → 首条 JSON 元信息 → 二进制块 → 凑满 size 结束
'use strict';

const CONNECT_TIMEOUT_MS = 10_000;
const META_TIMEOUT_MS = 6_000;
const STALL_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 60_000;
const CACHE_NAME = 'fc-media-v1';
const BREAKER_FAILS = 3;
const BREAKER_COOLDOWN_MS = 5 * 60_000;

let consecutiveFails = 0;
let breakerUntil = 0;
const inflight = new Map(); // hash -> Promise<Blob|null>

/** @type {Promise<{iceServers: any[], peerOnline: boolean}>|null} */
let iceConfigPromise = null;
function iceConfig() {
  iceConfigPromise ??= fetch('api/rtc/ice')
    .then((r) => (r.ok ? r.json() : { iceServers: [], peerOnline: false }))
    .catch(() => ({ iceServers: [], peerOnline: false }));
  return iceConfigPromise;
}

const MIME_BY_EXT = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif' };

function stripRelay(sdp) {
  return sdp
    .split('\r\n')
    .filter((line) => !(line.startsWith('a=candidate:') && / typ relay\b/.test(line)))
    .join('\r\n');
}

function p2pEnabled() {
  return typeof RTCPeerConnection === 'function' && Date.now() >= breakerUntil;
}
function noteSuccess() {
  consecutiveFails = 0;
}
function noteFailure() {
  consecutiveFails++;
  if (consecutiveFails >= BREAKER_FAILS) {
    breakerUntil = Date.now() + BREAKER_COOLDOWN_MS;
    consecutiveFails = 0;
  }
}

/**
 * 经 P2P 把一个文件拉成 Blob。失败 resolve null(调用方回退 HTTP)。
 * @param {string} hash 媒体文件名
 * @returns {Promise<Blob|null>}
 */
async function p2pDownload(hash) {
  if (!p2pEnabled()) return null;
  const cfg = await iceConfig();
  if (!cfg.peerOnline) return null;

  const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
  const cleanup = () => {
    try {
      pc.close();
    } catch {}
  };
  try {
    const dc = pc.createDataChannel('media', { ordered: true });
    dc.binaryType = 'arraybuffer';

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise((res) => {
      if (pc.iceGatheringState === 'complete') return res();
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && res());
      setTimeout(res, 3500);
    });
    const signalResp = await fetch('api/rtc/offer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sdp: stripRelay(pc.localDescription.sdp), type: 'offer' }),
    }).catch(() => null);
    if (!signalResp?.ok) throw new Error(`信令 HTTP ${signalResp?.status}`);
    const answer = await signalResp.json().catch(() => null);
    if (!answer?.sdp) throw new Error('信令应答非法');
    await pc.setRemoteDescription(answer);

    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('连接超时')), CONNECT_TIMEOUT_MS);
      dc.onopen = () => {
        clearTimeout(timer);
        res();
      };
      pc.addEventListener('iceconnectionstatechange', () => {
        if (pc.iceConnectionState === 'failed') {
          clearTimeout(timer);
          rej(new Error('ICE 失败'));
        }
      });
    });

    return await new Promise((resolve) => {
      const chunks = [];
      const decoder = new TextDecoder();
      let meta = null;
      let received = 0;
      const finish = (ok) => {
        clearTimeout(stallTimer);
        clearTimeout(totalTimer);
        cleanup();
        if (ok && meta && received >= meta.size) {
          const ext = hash.slice(hash.lastIndexOf('.'));
          resolve(new Blob(chunks, { type: MIME_BY_EXT[ext] ?? 'application/octet-stream' }));
        } else {
          resolve(null);
        }
      };
      const stallTimer = { id: 0 };
      const bumpStall = () => {
        clearTimeout(stallTimer.id);
        stallTimer.id = setTimeout(() => finish(false), STALL_TIMEOUT_MS);
      };
      bumpStall();
      const totalTimer = setTimeout(() => finish(false), TOTAL_TIMEOUT_MS);
      dc.onmessage = (ev) => {
        bumpStall();
        if (!meta) {
          try {
            meta = JSON.parse(typeof ev.data === 'string' ? ev.data : decoder.decode(ev.data));
          } catch {
            return finish(false);
          }
          if (meta.type === 'error' || !meta.size) return finish(false);
          return;
        }
        const bytes = ev.data.byteLength ?? 0;
        if (bytes) {
          chunks.push(ev.data);
          received += bytes;
        }
        if (received >= meta.size) finish(true);
      };
      dc.onclose = () => finish(false);
      dc.send(JSON.stringify({ type: 'get-file', hash }));
    });
  } catch {
    cleanup();
    return null;
  }
}

/**
 * 后台加速:如果缓存里没有,经 P2P 拉下来塞进 CacheStorage。
 * 幂等、并发去重;失败静默(下次再试)。返回是否命中缓存/拉取成功。
 * @param {string} hash
 * @returns {Promise<boolean>}
 */
export async function prefetchMedia(hash) {
  if (!hash || inflight.has(hash)) return inflight.get(hash) ?? false;
  const job = (async () => {
  // 同时最多 2 个 P2P 下载:家里上传带宽有限,喂满比铺开强
  while (inflight.size >= 2 && !inflight.has(hash)) {
    await Promise.race([...inflight.values()].map((p) => p.then(() => 0, () => 0)));
  }
  if (!hash || inflight.has(hash)) return inflight.get(hash) ?? false;
    try {
      const cache = await caches.open(CACHE_NAME);
      const url = new URL(`media/${hash}`, location.href);
      if (await cache.match(url)) return true;
      const blob = await p2pDownload(hash);
      if (!blob) {
        noteFailure();
        return false;
      }
      await cache.put(
        url,
        new Response(blob, {
          headers: {
            'Content-Type': blob.type,
            'Content-Length': String(blob.size),
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        }),
      );
      noteSuccess();
      return true;
    } catch {
      return false;
    } finally {
      inflight.delete(hash);
    }
  })();
  inflight.set(hash, job);
  return job;
}

/** 缓存里已有?(用于决定直接用 HTTP 地址还是等 P2P) @param {string} hash */
export async function hasCachedMedia(hash) {
  try {
    const cache = await caches.open(CACHE_NAME);
    return !!(await cache.match(new URL(`media/${hash}`, location.href)));
  } catch {
    return false;
  }
}

/** 对等端是否在线(给 UI 显示用,可空)。 */
export async function peerOnline() {
  return (await iceConfig()).peerOnline;
}
