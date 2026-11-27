// 媒体对等端接入与转发:服务器侧的 P2P 控制面。
//
// - /ws-peer:对等端(家里机器)的 WebSocket 长连接,auth 首条消息鉴权。
// - 信令:浏览器 POST offer → 经 ws 转给对等端 → 应答 answer(非 trickle,一次交换)。
// - 中转兜底:P2P 失败时 /media 请求经 ws 以 credit 协议从对等端拉文件,流式发给浏览器。
//   credit 协议:服务器先消费多少、再授权多少,避免 peer 把整个文件灌进服务器内存。
import { Readable } from 'node:stream';
import { WebSocketServer } from 'ws';
import { safeEqual } from './auth.js';
import { HttpError } from './http-util.js';

const OFFER_TIMEOUT_MS = 25_000;
const PULL_META_TIMEOUT_MS = 15_000;
const MAX_OFFERS_PER_PEER = 16; // 对等端同时处理的信令上限,防内存膨胀
const MAX_PULL_BYTES = 64 * 1024 * 1024;
const FRAME_FILE_CHUNK = 1;

/**
 * @param {{ingestToken: string, log?: any}} opts
 */
export function createPeerRelay({ ingestToken, log = console }) {
  /** @type {import('ws').WebSocket|null} 当前在线的对等端 */
  let peer = null;
  let nextId = 1;
  /** @type {Map<number, {resolve: Function, timer: any}>} 等待应答的信令 */
  const pendingOffers = new Map();
  /** @type {Map<number, any>} 进行中的中转拉流 */
  const pulls = new Map();

  const online = () => peer !== null && peer.readyState === peer.OPEN;

  function send(obj) {
    if (online()) peer.send(JSON.stringify(obj));
  }

  function dropPeer() {
    for (const [id, p] of pendingOffers) {
      clearTimeout(p.timer);
      p.resolve(null);
      pendingOffers.delete(id);
    }
    for (const [, pull] of pulls) pull.fail(new Error('对等端断开'));
    peer = null;
  }

  // ---- ws 消息 ----
  function onPeerMessage(data, isBinary) {
    if (isBinary) {
      if (data.length < 5 || data[0] !== FRAME_FILE_CHUNK) return;
      const id = data.readUInt32BE(1);
      pulls.get(id)?.pushChunk(data.subarray(5));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case 'rtc-answer': {
        const p = pendingOffers.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pendingOffers.delete(msg.id);
          p.resolve(msg.answer?.sdp ?? null);
        }
        break;
      }
      case 'rtc-error': {
        const p = pendingOffers.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pendingOffers.delete(msg.id);
          p.resolve(null);
        }
        break;
      }
      case 'file-meta':
        pulls.get(msg.id)?.setMeta(msg.size);
        break;
      case 'file-end':
        pulls.get(msg.id)?.finish();
        break;
      case 'file-error':
        pulls.get(msg.id)?.fail(new Error(msg.error || '对等端报错'));
        break;
      case 'ping':
        send({ type: 'pong', at: msg.at });
        break;
    }
  }

  // ---- 挂到 http server ----
  /** @param {import('node:http').Server} server */
  function attach(server) {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws-peer') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        // 首条消息必须是 auth,5 秒宽限
        const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);
        ws.once('message', (data) => {
          let msg = null;
          try {
            msg = JSON.parse(data.toString());
          } catch {}
          if (msg?.type !== 'auth' || typeof msg.token !== 'string' || !safeEqual(msg.token, ingestToken)) {
            clearTimeout(authTimer);
            ws.close(4003, 'auth failed');
            return;
          }
          clearTimeout(authTimer);
          if (peer && peer !== ws) {
            log.log('[peer] 新连接顶替旧连接');
            try {
              peer.close(4000, 'replaced');
            } catch {}
            dropPeer();
          }
          peer = ws;
          log.log('[peer] 对等端上线');
          ws.isAlive = true;
          ws.on('pong', () => (ws.isAlive = true));
          ws.on('message', (d, isBinary) => {
            try {
              onPeerMessage(d, isBinary);
            } catch (err) {
              log.error('[peer] 消息处理失败', err);
            }
          });
          ws.on('close', () => {
            if (peer === ws) {
              log.log('[peer] 对等端离线');
              dropPeer();
            }
          });
          ws.on('error', () => {});
        });
      });
    });
    // 30s 探活,60s 无响应断开
    const heartbeat = setInterval(() => {
      if (!peer) return;
      if (peer.isAlive === false) {
        log.log('[peer] 心跳超时');
        peer.terminate();
        return;
      }
      peer.isAlive = false;
      try {
        peer.ping();
      } catch {}
    }, 30_000);
    heartbeat.unref();
  }

  // ---- 信令转发 ----
  /**
   * 把浏览器的 offer SDP 转给对等端,等 answer。
   * @param {string} sdp
   * @returns {Promise<string|null>} answer SDP;null = 失败/超时/无对等端
   */
  function forwardOffer(sdp) {
    if (!online()) return Promise.resolve(null);
    if (pendingOffers.size >= MAX_OFFERS_PER_PEER) return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingOffers.delete(id);
        send({ type: 'rtc-abort', id });
        resolve(null);
      }, OFFER_TIMEOUT_MS);
      timer.unref();
      pendingOffers.set(id, { resolve, timer });
      send({ type: 'rtc-offer', id, offer: { type: 'offer', sdp } });
    });
  }

  // ---- 中转拉流 ----
  class PullStream extends Readable {
    constructor(id) {
      super();
      this.id = id;
      this.queue = [];
      this.metaSize = null;
      this.error = null;
      this.ended = false;
      this.waiting = null;
      this.sentToClient = 0;
    }
    setMeta(size) {
      this.metaSize = size;
      if (size > MAX_PULL_BYTES) return this.fail(new Error('文件太大'));
      this._notify();
    }
    pushChunk(chunk) {
      this.queue.push(chunk);
      this._notify();
    }
    finish() {
      this.ended = true;
      this._notify();
    }
    fail(err) {
      this.error = err;
      this.ended = true;
      pulls.delete(this.id);
      this._notify();
    }
    _notify() {
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        w();
      }
    }
    async _read() {
      // 等 meta 到达才知道能不能开始
      for (;;) {
        if (this.error) return this.destroy(this.error);
        if (this.queue.length) {
          const chunk = this.queue.shift();
          this.push(chunk);
          this.sentToClient += chunk.length;
          // 消费了多少就再授权多少(credit),起点额度由对等端自持
          send({ type: 'grant', id: this.id, bytes: chunk.length });
          return;
        }
        if (this.ended) {
          pulls.delete(this.id);
          return this.push(null);
        }
        await new Promise((res) => (this.waiting = res));
      }
    }
    _destroy(err, cb) {
      send({ type: 'cancel-file', id: this.id });
      pulls.delete(this.id);
      cb(err);
    }
  }

  /**
   * 从对等端拉一个文件。
   * @param {string} name 媒体文件名(sha1+ext)
   * @returns {Promise<{size: number, stream: Readable}>}
   */
  async function pullFile(name) {
    if (!online()) throw new HttpError(503, '媒体源不在线');
    const id = nextId++;
    const stream = new PullStream(id);
    pulls.set(id, stream);
    send({ type: 'get-file', id, hash: name });
    // 等 file-meta
    const deadline = Date.now() + PULL_META_TIMEOUT_MS;
    while (stream.metaSize === null && !stream.error && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
    }
    if (stream.error) throw stream.error instanceof HttpError ? stream.error : new HttpError(502, `拉取失败: ${stream.error.message}`);
    if (stream.metaSize === null) {
      stream.destroy();
      throw new HttpError(504, '对等端响应超时');
    }
    return { size: stream.metaSize, stream };
  }

  return {
    attach,
    forwardOffer,
    pullFile,
    get online() {
      return online();
    },
  };
}
