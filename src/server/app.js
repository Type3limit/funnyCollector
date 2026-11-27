// HTTP 应用：路由、ingest 鉴权、媒体收发、静态文件、保留期清理。index.js 负责读环境变量与监听端口。
// 查看端是公开的（无登录）；nsfw ≥ 2 的帖子与 hidden 一样永不下发（见 db.js）。
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEDIA_NAME_RE, validatePost } from '../shared/post.js';
import { safeEqual } from './auth.js';
import { FeedDb, TABS, decodeCursor } from './db.js';
import {
  HttpError,
  MIME,
  consumeBody,
  drainRequest,
  readJson,
  sendEmpty,
  sendFile,
  sendJson,
  sendJsonText,
} from './http-util.js';
import { createPeerRelay } from './peer-relay.js';

export const DEFAULT_WEB_DIR = fileURLToPath(new URL('../../web/', import.meta.url));
const MAX_MEDIA = 64 * 1024 * 1024;
const MAX_POSTS_BODY = 8 * 1024 * 1024;
const MAX_SMALL_BODY = 256 * 1024;
const DAY_MS = 24 * 3600 * 1000;
const FEEDBACK_ACTIONS = new Set(['up', 'down', 'fav', 'unfav', 'clear']);
const STATIC_NAME_RE = /^[\w-]+(\.[\w-]+)*$/;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};
const PAGE_HEADERS = {
  ...SECURITY_HEADERS,
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; worker-src 'self'; frame-src https://player.bilibili.com https://*.bilibili.com; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'",
};

/**
 * @typedef {object} AppOptions
 * @property {string} dataDir
 * @property {string} ingestToken
 * @property {number} [halfLifeHours]   默认 72
 * @property {number} [retentionDays]   默认 30
 * @property {string} [webDir]
 * @property {number} [hotDebounceMs]   反馈后重算 hot 的最小间隔，默认 10 s
 * @property {Pick<Console, 'log'|'error'>} [log]
 */

/** @param {AppOptions} opts */
export function createApp(opts) {
  const {
    dataDir,
    ingestToken,
    halfLifeHours = 72,
    retentionDays = 30,
    webDir = DEFAULT_WEB_DIR,
    hotDebounceMs = 10_000,
    log = console,
  } = opts;
  if (typeof ingestToken !== 'string' || !ingestToken) throw new Error('缺少配置 ingestToken');
  const mediaDir = path.join(dataDir, 'media');
  const tmpDir = path.join(mediaDir, '.tmp');
  mkdirSync(tmpDir, { recursive: true });
  const db = new FeedDb(path.join(dataDir, 'fun.db'), { halfLifeHours });

  // ---- 媒体对等端(P2P 控制面):家里机器的 ws 接入 + 信令转发 + 中转拉流 ----
  const peerRelay = createPeerRelay({ ingestToken, log });

  // ---- hot 重算节流：反馈后至多每 hotDebounceMs 一次 ----
  /** @type {NodeJS.Timeout|null} */
  let hotTimer = null;
  let lastHotAt = 0;
  function scheduleHot() {
    if (hotTimer) return;
    hotTimer = setTimeout(() => {
      hotTimer = null;
      lastHotAt = Date.now();
      try {
        db.recomputeHot();
      } catch (err) {
        log.error('[hot] 重算失败', err);
      }
    }, Math.max(0, lastHotAt + hotDebounceMs - Date.now()));
    hotTimer.unref();
  }

  // ---- 鉴权（只有 ingest 需要） ----
  function requireIngest(req) {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''));
    if (!m || !safeEqual(m[1].trim(), ingestToken)) throw new HttpError(401, 'ingest token 无效');
  }
  function requireMethod(req, ...methods) {
    if (!methods.includes(req.method)) throw new HttpError(405, `不支持 ${req.method}`);
  }

  // ---- 媒体 ----
  /** @param {string} name */
  function mediaPath(name) {
    if (!MEDIA_NAME_RE.test(name)) throw new HttpError(400, '媒体文件名非法');
    return path.join(mediaDir, name);
  }
  const exists = (file) => stat(file).then((s) => s.isFile(), () => false);

  async function putMedia(req, res, name) {
    const final = mediaPath(name);
    if (await exists(final)) {
      req.resume();
      db.unregisterRemote(name); // 服务器已有实体文件,远端登记没用了
      return sendJson(res, 200, { name, created: false });
    }
    const tmp = path.join(tmpDir, `${randomUUID()}.part`);
    const ws = createWriteStream(tmp, { flags: 'wx' });
    const hash = createHash('sha1');
    let wsError = null;
    ws.on('error', (err) => (wsError = err));
    try {
      await consumeBody(req, MAX_MEDIA, (chunk) => {
        if (wsError) throw wsError;
        hash.update(chunk);
        if (!ws.write(chunk)) return once(ws, 'drain');
      });
      ws.end();
      await once(ws, 'close');
      if (wsError) throw wsError;
      if (hash.digest('hex') !== name.slice(0, 40)) throw new HttpError(400, 'sha1 与文件名不符');
      await rename(tmp, final);
    } catch (err) {
      ws.destroy();
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    db.unregisterRemote(name);
    sendJson(res, 201, { name, created: true });
  }

  async function getMedia(req, res, name) {
    if (!MEDIA_NAME_RE.test(name)) throw new HttpError(404, '没有这个文件');
    const ok = await sendFile(req, res, path.join(mediaDir, name), {
      contentType: MIME[path.extname(name)] ?? 'application/octet-stream',
      cacheControl: 'public, max-age=31536000, immutable',
      etag: `"${name.slice(0, 40)}"`,
      headers: SECURITY_HEADERS,
    });
    if (ok) return;
    // 服务器没有实体文件:登记为远端的走中转拉流(对等端经 ws 推块,这里流式转发)
    if (!db.isRemote(name)) throw new HttpError(404, '没有这个文件');
    const { size, stream } = await peerRelay.pullFile(name);
    if (res.headersSent || res.destroyed) {
      stream.destroy();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(name)] ?? 'application/octet-stream',
      'Content-Length': size,
      'Cache-Control': 'public, max-age=120',
      ...SECURITY_HEADERS,
    });
    const { pipeline } = await import('node:stream/promises');
    await pipeline(stream, res).catch(() => {});
  }

  // ---- 静态文件 ----
  async function serveStatic(req, res, pathname) {
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!STATIC_NAME_RE.test(name)) throw new HttpError(404, '没有这个页面');
    const ext = path.extname(name);
    const ok = await sendFile(req, res, path.join(webDir, name), {
      contentType: MIME[ext] ?? 'application/octet-stream',
      cacheControl: 'no-cache',
      headers: ext === '.html' ? PAGE_HEADERS : SECURITY_HEADERS,
    });
    if (!ok) throw new HttpError(404, '没有这个页面');
  }

  // ---- 查看端 API ----
  function parseFeedQuery(sp) {
    const tab = sp.get('tab') || 'best';
    if (!TABS.includes(tab)) throw new HttpError(400, 'tab 非法');
    const limitRaw = sp.get('limit');
    const limit = limitRaw === null || limitRaw === '' ? 20 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'limit 应为 1–100');
    const cursorRaw = sp.get('cursor');
    let cursor = null;
    if (cursorRaw) {
      cursor = decodeCursor(tab, cursorRaw);
      if (!cursor) throw new HttpError(400, 'cursor 非法');
    }
    return {
      tab,
      source: sp.get('source') || undefined,
      channel: sp.get('channel') || undefined,
      limit,
      cursor,
    };
  }

  async function ingestPosts(req, res) {
    const body = await readJson(req, MAX_POSTS_BODY);
    if (!body || !Array.isArray(body.posts)) throw new HttpError(400, '需要 {posts: Post[]}');
    const ok = [];
    const rejected = [];
    const seenIds = new Set();
    for (const post of body.posts) {
      const errors = validatePost(post);
      if (!errors.length && seenIds.has(post.id)) errors.push('同一批里重复的 id');
      if (errors.length) rejected.push({ id: typeof post?.id === 'string' ? post.id : null, errors });
      else {
        seenIds.add(post.id);
        ok.push(post);
      }
    }
    const upserted = db.upsertPosts(ok);
    sendJson(res, 200, { upserted, rejected });
  }

  async function feedback(req, res) {
    const body = await readJson(req, MAX_SMALL_BODY);
    if (typeof body?.id !== 'string' || !FEEDBACK_ACTIONS.has(body.action)) {
      throw new HttpError(400, '需要 {id, action: up|down|fav|unfav|clear}');
    }
    if (!db.feedback(body.id, body.action)) throw new HttpError(404, '没有这条帖子');
    scheduleHot();
    sendEmpty(res, 204);
  }

  async function seen(req, res) {
    const body = await readJson(req, MAX_SMALL_BODY);
    const ids = body?.ids;
    if (!Array.isArray(ids) || ids.length > 2000 || !ids.every((id) => typeof id === 'string' && id.length <= 500)) {
      throw new HttpError(400, '需要 {ids: string[]}（≤ 2000 条）');
    }
    db.markSeen(ids);
    sendEmpty(res, 204);
  }

  // ---- 路由 ----
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;

    if (p.startsWith('/api/ingest/')) {
      requireIngest(req);
      const media = /^\/api\/ingest\/media\/([^/]+)$/.exec(p);
      if (media) {
        requireMethod(req, 'HEAD', 'PUT');
        if (req.method === 'PUT') return putMedia(req, res, media[1]);
        // HEAD:服务器有实体文件、或登记为远端(对等端持有)都算"存在"
        const onServer = await exists(mediaPath(media[1]));
        return sendEmpty(res, onServer || db.isRemote(media[1]) ? 200 : 404);
      }
      if (p === '/api/ingest/remote') {
        requireMethod(req, 'POST');
        const body = await readJson(req, MAX_SMALL_BODY);
        const files = body?.files;
        if (!Array.isArray(files) || files.length > 500 || !files.every((f) => typeof f === 'string' && MEDIA_NAME_RE.test(f))) {
          throw new HttpError(400, '需要 {files: 合法媒体文件名[]}（≤ 500 个）');
        }
        for (const f of files) db.registerRemote(f);
        return sendJson(res, 200, { registered: files.length, peerOnline: peerRelay.online });
      }
      if (p === '/api/ingest/posts') {
        requireMethod(req, 'POST');
        return ingestPosts(req, res);
      }
      throw new HttpError(404, '没有这个接口');
    }

    if (p.startsWith('/api/')) {
      switch (p) {
        case '/api/feed': {
          requireMethod(req, 'GET');
          const { items, nextCursor } = db.feed(parseFeedQuery(url.searchParams));
          return sendJsonText(res, 200, `{"items":[${items.join(',')}],"nextCursor":${JSON.stringify(nextCursor)}}`);
        }
        case '/api/channels':
          requireMethod(req, 'GET');
          return sendJson(res, 200, db.channels());
        case '/api/feedback':
          requireMethod(req, 'POST');
          return feedback(req, res);
        case '/api/seen':
          requireMethod(req, 'POST');
          return seen(req, res);
        case '/api/stats':
          requireMethod(req, 'GET');
          return sendJson(res, 200, db.stats());
        case '/api/rtc/ice':
          requireMethod(req, 'GET');
          return sendJson(res, 200, { iceServers: opts.iceServers ?? [], peerOnline: peerRelay.online });
        case '/api/rtc/offer': {
          requireMethod(req, 'POST');
          const body = await readJson(req, 512 * 1024);
          if (typeof body?.sdp !== 'string' || body.sdp.length < 100 || body.sdp.length > 256 * 1024) {
            throw new HttpError(400, '需要 {sdp: offer SDP}');
          }
          const answer = await peerRelay.forwardOffer(body.sdp);
          if (!answer) throw new HttpError(peerRelay.online ? 504 : 503, peerRelay.online ? '对等端应答超时' : '媒体源不在线');
          return sendJson(res, 200, { sdp: answer, type: 'answer' });
        }
        default:
          throw new HttpError(404, '没有这个接口');
      }
    }

    requireMethod(req, 'GET', 'HEAD');
    if (p.startsWith('/media/')) return getMedia(req, res, p.slice('/media/'.length));
    return serveStatic(req, res, p);
  }

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log.error(`[http] ${req.method} ${req.url}`, err);
      // 请求体没读完（413 等）先读掉，客户端才能收到错误；太大 / 超时就关连接
      const headers = (await drainRequest(req)) ? {} : { Connection: 'close' };
      if (req.method === 'HEAD') sendEmpty(res, status, headers);
      else sendJson(res, status, { error: status === 500 ? '服务器内部错误' : err.message }, headers);
    }
  });
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy(err);
  });

  peerRelay.attach(server);

  // ---- 保留期清理 ----
  async function runRetention(now = Date.now()) {
    const deleted = db.deleteOlderThan(now - retentionDays * DAY_MS);
    const keep = db.referencedMedia();
    let removed = 0;
    const sweep = async (dir, shouldRemove) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !shouldRemove(entry.name)) continue;
        const file = path.join(dir, entry.name);
        try {
          if ((await stat(file)).mtimeMs < now - DAY_MS) {
            await unlink(file);
            removed++;
          }
        } catch {}
      }
    };
    await sweep(mediaDir, (name) => !keep.has(name));
    await sweep(tmpDir, () => true);
    log.log(`[retention] 删除帖子 ${deleted} 条，媒体 ${removed} 个`);
    return { deletedPosts: deleted, removedMedia: removed };
  }

  async function close() {
    clearTimeout(hotTimer);
    hotTimer = null;
    if (server.listening) {
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await closed;
    }
    db.close();
  }

  return { server, db, runRetention, recomputeHot: () => db.recomputeHot(), close };
}
