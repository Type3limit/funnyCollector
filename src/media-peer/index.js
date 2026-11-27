// 媒体对等端守护进程:常驻家里机器,把采集机本地的大媒体文件通过 WebRTC P2P 直接发给浏览器。
//
// 三条线:
// 1. 控制面:WebSocket 长连接到服务器 /ws-peer(重连 + 心跳),接收信令转发与拉流请求。
// 2. P2P 数据面:浏览器 POST /api/rtc/offer → 服务器经 WS 转来 → 这里建 RTCPeerConnection 应答,
//    浏览器经 DataChannel 拉文件。非 trickle ICE:candidate 全在 SDP 里,一次交换。
// 3. 中转兜底:P2P 失败时浏览器直接 HTTP 拉服务器,服务器经 WS 以 credit 协议从这里拉文件再转发。
//
// 关键点(都来自实测):
// - 用 @roamhq/wrtc 原生库(NAS Bridge 同款),不用 werift——后者 SCTP 实现传不动数据。
// - ICE 失败的 peer 整个重建,不做原地 ice restart(NAS Bridge 修过的坑 d8869d0)。
// - 分块 64 KB,高低水位 4 MB / 512 KB(NAS Bridge 实测参数)。
// - werift 那种进程级崩溃不存在,但原生库在退出阶段可能崩,退出用 process.exit 兜底。
import { appendFileSync, createReadStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire, } from 'node:module';
import { inspect } from 'node:util';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const wrtcPkg = require('@roamhq/wrtc');
const wrtc = wrtcPkg?.default ?? wrtcPkg;
const { RTCPeerConnection } = wrtc;

const MEDIA_NAME_RE = /^[0-9a-f]{40}\.(webp|jpg|png|gif|mp4|webm)$/;
const CHUNK_DC = 64 * 1024; // DataChannel 分块
const CHUNK_WS = 256 * 1024; // 中转分块(大一点,少几轮交互)
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 512 * 1024;
const MAX_PEERS = 12; // 同时存在的 RTCPeerConnection 上限
const OFFER_TIMEOUT_MS = 20_000; // gathering + 应答整体上限,要比服务器中转超时短
const WS_PULL_CREDIT = 2 * 1024 * 1024; // 中转初始额度
const WS_RECONNECT_MAX_MS = 30_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

let peerLogFile = '';
function setPeerLogFile(file) {
  peerLogFile = file || '';
  if (!peerLogFile) return;
  try {
    mkdirSync(dirname(peerLogFile), { recursive: true });
    if (statSync(peerLogFile).size > LOG_MAX_BYTES) renameSync(peerLogFile, `${peerLogFile}.1`);
  } catch {}
}

const log = (...a) => {
  const ts = new Date().toLocaleString('sv-SE', { hour12: false });
  const msg = a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.stack || x.message : inspect(x, { depth: 2 }))).join(' ');
  const line = `${ts} [peer] ${msg}`;
  console.log(line);
  if (peerLogFile) {
    try {
      appendFileSync(peerLogFile, `${line}\n`);
    } catch {}
  }
};

/**
 * 把 SDP 里 0.0.0.0 的 host candidate 换成真实局域网 IPv4(保留 IPv6 与 srflx)。
 * roamhq/wrtc 绑通配地址时能收到包,但广告 0.0.0.0 对端没法连。
 * @param {string} sdp @param {string[]} lanIps
 */
export function patchHostCandidates(sdp, lanIps) {
  if (!lanIps.length) return sdp;
  const lines = sdp.split('\r\n');
  const out = [];
  for (const line of lines) {
    if (!line.startsWith('a=candidate:')) {
      out.push(line);
      continue;
    }
    const parts = line.split(' ');
    if (parts[4] !== '0.0.0.0' && parts[4] !== '::') {
      out.push(line);
      continue;
    }
    if (parts[4] === '::') continue; // IPv6 通配广告没有意义,直接丢
    for (const ip of lanIps) {
      const p = [...parts];
      p[4] = ip;
      out.push(p.join(' '));
    }
  }
  return out.join('\r\n');
}

/** 去掉 relay candidate:宁可走服务器中转,也不要把流量堆到 TURN 上(成本一样,中转更简单)。 */
export function stripRelayCandidates(sdp) {
  return sdp
    .split('\r\n')
    .filter((line) => !(line.startsWith('a=candidate:') && / typ relay\b/.test(line)))
    .join('\r\n');
}

export function lanIPv4s() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

/**
 * 经 DataChannel 把一个文件发给浏览器。
 * 协议:第一条消息是 JSON 元信息(Buffer),之后全是二进制块,凑满 size 即结束。
 * @param {any} channel @param {string} file @param {number} id
 */
function serveFileOverChannel(channel, file, size, logPrefix) {
  channel.send(Buffer.from(JSON.stringify({ type: 'file-meta', size })));
  let off = 0;
  const stream = createReadStream(file, { highWaterMark: CHUNK_DC });
  const cleanup = () => {
    channel.onbufferedamountlow = null;
    stream.destroy();
  };
  const pump = async () => {
    if (channel.readyState !== 'open') {
      stream.destroy();
      return;
    }
    for await (const chunk of stream) {
      while (channel.bufferedAmount >= HIGH_WATER && channel.readyState === 'open') {
        await new Promise((res) => {
          channel.bufferedAmountLowThreshold = LOW_WATER;
          channel.onbufferedamountlow = res;
          setTimeout(res, 500);
        });
      }
      if (channel.readyState !== 'open') {
        stream.destroy();
        return;
      }
      channel.send(chunk);
      off += chunk.length;
    }
    if (off >= size) log(logPrefix, '发完', size, '字节');
  };
  pump().catch((err) => log(logPrefix, '发送失败:', err.message));
  channel.onclose = cleanup;
}

/**
 * 建一个应答对等连接:接 offer → gathering 完成 → 返回 answer SDP。
 * DataChannel 由浏览器创建(协商过来的),label 'media'。
 * @param {{sdp: string}} offer @param {{iceServers: any[], mediaDir: string, lanIps: string[]}} ctx
 */
async function answerOffer(offer, { iceServers, mediaDir, lanIps }) {
  const pc = new RTCPeerConnection({ iceServers });
  const state = { done: false };
  pc.oniceconnectionstatechange = () => {
    log('iceConnection:', pc.iceConnectionState);
    if (['failed', 'closed'].includes(pc.iceConnectionState)) {
      try {
        pc.close();
      } catch {}
    }
  };
  pc.ondatachannel = ({ channel }) => {
    channel.binaryType = 'arraybuffer';
    channel.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type !== 'get-file' || typeof msg.hash !== 'string') return;
      if (!MEDIA_NAME_RE.test(msg.hash)) return;
      const file = join(mediaDir, msg.hash);
      if (!existsSync(file)) {
        channel.send(Buffer.from(JSON.stringify({ type: 'error', error: '没有文件' })));
        return;
      }
      const size = statSync(file).size;
      serveFileOverChannel(channel, file, size, `[dc ${msg.hash.slice(0, 8)}]`);
    };
  };
  await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  // 非 trickle:等 gathering 完成,candidate 全进 SDP。roamhq/wrtc 是 DOM 风格 on* 属性。
  await new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && res();
    setTimeout(res, OFFER_TIMEOUT_MS).unref?.();
  });
  const sdp = stripRelayCandidates(patchHostCandidates(pc.localDescription.sdp, lanIps));
  return { sdp, pc };
}

/**
 * 启动媒体对等端。
 * @param {{serverUrl: string, token: string, mediaDir: string, stun?: string, logFile?: string}} cfg
 */
export async function startMediaPeer(cfg) {
  const { serverUrl, token, mediaDir, stun, logFile } = cfg;
  if (logFile) setPeerLogFile(logFile);
  const iceServers = stun ? [{ urls: [stun] }] : [];
  const lanIps = lanIPv4s();
  log('启动 mediaDir=', mediaDir, 'stun=', stun || '(无)', 'lan:', lanIps.join(','));
  mkdirSync(mediaDir, { recursive: true });

  /** @type {Map<number, {pc: any, at: number}>} 进行中的 P2P 会话 */
  const peers = new Map();
  let nextPcId = 1;
  /** @type {Map<number, {granted: number, sent: number, stream: any}>} 中转拉流会话 */
  const pulls = new Map();
  /** @type {WebSocket|null} */
  let ws = null;
  let wsOpen = false;
  let reconnectDelay = 2000;
  let stopped = false;

  function cleanupPeer(id) {
    const entry = peers.get(id);
    if (!entry) return;
    peers.delete(id);
    try {
      entry.pc.close();
    } catch {}
  }

  // 定期清理僵尸 peer(浏览器走了但 close 事件没来的)
  const reaper = setInterval(() => {
    for (const [id, entry] of peers) {
      const state = entry.pc.iceConnectionState;
      if (['failed', 'closed', 'disconnected'].includes(state) || Date.now() - entry.at > 10 * 60_000) cleanupPeer(id);
    }
  }, 60_000);
  reaper.unref();

  function send(obj) {
    if (wsOpen && ws) ws.send(JSON.stringify(obj));
  }

  /** 中转拉流:credit 协议,服务器给多少额度发多少。 */
  async function handleWsGetFile(msg) {
    const { id, hash } = msg;
    if (!MEDIA_NAME_RE.test(hash)) return send({ type: 'file-error', id, error: 'hash 非法' });
    const file = join(mediaDir, hash);
    if (!existsSync(file)) return send({ type: 'file-error', id, error: '没有文件' });
    const size = statSync(file).size;
    const session = { granted: WS_PULL_CREDIT, sent: 0, offset: 0, size };
    pulls.set(id, session);
    send({ type: 'file-meta', id, size });
    pumpPull(id, file);
  }

  async function pumpPull(id, file) {
    const session = pulls.get(id);
    if (!session) return;
    const stream = createReadStream(file, { highWaterMark: CHUNK_WS });
    for await (const chunk of stream) {
      const s = pulls.get(id);
      if (!s) {
        stream.destroy();
        return;
      }
      while (s.sent >= s.granted) {
        await new Promise((res) => setTimeout(res, 100));
        if (!pulls.has(id)) {
          stream.destroy();
          return;
        }
      }
      sendBinaryFrame(id, chunk);
      s.sent += chunk.length;
    }
    if (pulls.has(id)) {
      send({ type: 'file-end', id });
      pulls.delete(id);
    }
  }

  function sendBinaryFrame(id, chunk) {
    if (!wsOpen || !ws) return;
    const head = Buffer.alloc(5);
    head.writeUInt8(1, 0); // 帧类型 1 = 文件块
    head.writeUInt32BE(id, 1);
    ws.send(Buffer.concat([head, chunk]));
  }

  async function handleMessage(raw, isBinary) {
    if (isBinary) {
      // 服务器不会给我们发二进制,忽略
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case 'rtc-offer': {
        if (peers.size >= MAX_PEERS) {
          send({ type: 'rtc-error', id: msg.id, error: 'peer 忙' });
          return;
        }
        const id = msg.id;
        try {
          const { sdp, pc } = await answerOffer(msg.offer, { iceServers, mediaDir, lanIps });
          peers.set(id, { pc, at: Date.now() });
          send({ type: 'rtc-answer', id, answer: { type: 'answer', sdp } });
          log('应答 offer', id, 'candidates:', (sdp.match(/a=candidate/g) || []).length);
        } catch (err) {
          send({ type: 'rtc-error', id, error: err.message });
          log('应答失败', id, err.message);
        }
        break;
      }
      case 'rtc-abort':
        cleanupPeer(msg.id);
        break;
      case 'get-file':
        handleWsGetFile(msg);
        break;
      case 'grant': {
        const s = pulls.get(msg.id);
        if (s) s.granted += msg.bytes || 0;
        break;
      }
      case 'cancel-file':
        pulls.delete(msg.id);
        break;
    }
  }

  function connect() {
    if (stopped) return;
    const url = new URL(serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = url.pathname.replace(/\/$/, '') + '/ws-peer';
    log('连接服务器', url.toString());
    ws = new WebSocket(url.toString(), { perMessageDeflate: false, handshakeTimeout: 15_000 });
    ws.on('open', () => {
      wsOpen = true;
      reconnectDelay = 2000;
      ws.send(JSON.stringify({ type: 'auth', token, version: 1 }));
      log('ws 已连接');
    });
    ws.on('message', (data, isBinary) => handleMessage(data, isBinary).catch((err) => log('消息处理失败:', err.message)));
    ws.on('close', () => {
      wsOpen = false;
      pulls.clear();
      if (stopped) return;
      log(`ws 断开,${reconnectDelay / 1000}s 后重连`);
      setTimeout(connect, reconnectDelay).unref?.();
      reconnectDelay = Math.min(reconnectDelay * 2, WS_RECONNECT_MAX_MS);
    });
    ws.on('error', (err) => log('ws 错误:', err.message));
    // 心跳:25s 一次,防 NAT 会话过期
    const ping = setInterval(() => {
      if (!wsOpen) return;
      send({ type: 'ping', at: Date.now() });
    }, 25_000);
    ping.unref();
    ws.on('close', () => clearInterval(ping));
  }

  connect();

  return {
    stop() {
      stopped = true;
      try {
        ws?.close();
      } catch {}
      for (const id of [...peers.keys()]) cleanupPeer(id);
    },
  };
}

// ---- 直接运行 ----
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { readFileSync } = await import('node:fs');
  const config = JSON.parse(readFileSync(join(ROOT, 'config', 'collector.json'), 'utf8'));
  const peerCfg = config.mediaPeer || {};
  if (!peerCfg.enabled) {
    console.error('config/collector.json 里 mediaPeer.enabled 不是 true,退出');
    process.exit(1);
  }
  const dataDir = resolve(ROOT, config.dataDir || 'data');
  // 环境变量覆盖优先(本地端到端测试用):PEER_SERVER_URL / PEER_MEDIA_DIR / PEER_STUN / PEER_TOKEN
  const mediaDir = process.env.PEER_MEDIA_DIR || join(dataDir, 'media');
  const serverUrl = String(process.env.PEER_SERVER_URL || config.server?.url || '').replace(/\/+$/, '');
  if (!serverUrl) {
    console.error('缺少 server.url');
    process.exit(1);
  }
  const stun = process.env.PEER_STUN !== undefined ? process.env.PEER_STUN : (peerCfg.stun ?? 'stun:nasbridge.online:3478');
  const instance = await startMediaPeer({
    serverUrl,
    token: process.env.PEER_TOKEN || config.server?.ingestToken,
    mediaDir,
    stun,
    logFile: process.env.PEER_LOG_FILE || join(dataDir, 'peer.log'),
  });
  const quit = (sig) => {
    console.log(`收到 ${sig},退出`);
    instance.stop();
    // roamhq/wrtc 在自然退出阶段可能崩溃(NAS Bridge 实测),直接强退
    setTimeout(() => process.exit(0), 500);
  };
  process.on('SIGINT', () => quit('SIGINT'));
  process.on('SIGTERM', () => quit('SIGTERM'));
}
