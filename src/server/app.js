// HTTP 应用：路由、鉴权、媒体收发、静态文件、保留期清理。index.js 负责读环境变量与监听端口。
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEDIA_NAME_RE, validatePost } from '../shared/post.js';
import {
  COOKIE_NAME,
  LoginThrottle,
  SESSION_MS,
  clientIp,
  parseCookies,
  safeEqual,
  sessionCookie,
  signSession,
  verifySession,
} from './auth.js';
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
    "script-src 'self'; connect-src 'self'; frame-src https://player.bilibili.com https://*.bilibili.com; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'",
};

/**
 * @typedef {object} AppOptions
 * @property {string} dataDir
 * @property {string} viewPassword
 * @property {string} ingestToken
 * @property {string} cookieSecret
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
    viewPassword,
    ingestToken,
    cookieSecret,
    halfLifeHours = 72,
    retentionDays = 30,
    webDir = DEFAULT_WEB_DIR,
    hotDebounceMs = 10_000,
    log = console,
  } = opts;
  for (const [k, v] of Object.entries({ viewPassword, ingestToken, cookieSecret })) {
    if (typeof v !== 'string' || !v) throw new Error(`缺少配置 ${k}`);
  }
  const mediaDir = path.join(dataDir, 'media');
  const tmpDir = path.join(mediaDir, '.tmp');
  mkdirSync(tmpDir, { recursive: true });
  const db = new FeedDb(path.join(dataDir, 'fun.db'), { halfLifeHours });
  const throttle = new LoginThrottle();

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

  // ---- 鉴权 ----
  const hasSession = (req) => verifySession(cookieSecret, parseCookies(req.headers.cookie)[COOKIE_NAME]);
  function requireSession(req) {
    if (!hasSession(req)) throw new HttpError(401, '未登录');
  }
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
    sendJson(res, 201, { name, created: true });
  }

  async function getMedia(req, res, name) {
    if (!MEDIA_NAME_RE.test(name)) throw new HttpError(404, '没有这个文件');
    const ok = await sendFile(req, res, path.join(mediaDir, name), {
      contentType: MIME[path.extname(name)] ?? 'application/octet-stream',
      cacheControl: 'private, max-age=31536000, immutable',
      etag: `"${name.slice(0, 40)}"`,
      headers: SECURITY_HEADERS,
    });
    if (!ok) throw new HttpError(404, '没有这个文件');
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
      nsfw: sp.get('nsfw') === '1',
      limit,
      cursor,
    };
  }

  async function login(req, res) {
    const ip = clientIp(req);
    if (throttle.blocked(ip)) throw new HttpError(429, '失败次数太多，10 分钟后再试');
    const body = await readJson(req, MAX_SMALL_BODY);
    if (!safeEqual(body?.password, viewPassword)) {
      throttle.fail(ip);
      throw new HttpError(401, '密码不对');
    }
    throttle.reset(ip);
    sendEmpty(res, 204, { 'Set-Cookie': sessionCookie(req, signSession(cookieSecret), SESSION_MS / 1000) });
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
        return sendEmpty(res, (await exists(mediaPath(media[1]))) ? 200 : 404);
      }
      if (p === '/api/ingest/posts') {
        requireMethod(req, 'POST');
        return ingestPosts(req, res);
      }
      throw new HttpError(404, '没有这个接口');
    }

    if (p.startsWith('/api/')) {
      switch (p) {
        case '/api/login':
          requireMethod(req, 'POST');
          return login(req, res);
        case '/api/logout':
          requireMethod(req, 'POST');
          return sendEmpty(res, 204, { 'Set-Cookie': sessionCookie(req, '', 0) });
        case '/api/me':
          requireMethod(req, 'GET');
          requireSession(req);
          return sendJson(res, 200, { ok: true });
        case '/api/feed': {
          requireMethod(req, 'GET');
          requireSession(req);
          const { items, nextCursor } = db.feed(parseFeedQuery(url.searchParams));
          return sendJsonText(res, 200, `{"items":[${items.join(',')}],"nextCursor":${JSON.stringify(nextCursor)}}`);
        }
        case '/api/channels':
          requireMethod(req, 'GET');
          requireSession(req);
          return sendJson(res, 200, db.channels(url.searchParams.get('nsfw') === '1'));
        case '/api/feedback':
          requireMethod(req, 'POST');
          requireSession(req);
          return feedback(req, res);
        case '/api/seen':
          requireMethod(req, 'POST');
          requireSession(req);
          return seen(req, res);
        case '/api/stats':
          requireMethod(req, 'GET');
          requireSession(req);
          return sendJson(res, 200, db.stats());
        default:
          throw new HttpError(404, '没有这个接口');
      }
    }

    requireMethod(req, 'GET', 'HEAD');
    if (p.startsWith('/media/')) {
      requireSession(req);
      return getMedia(req, res, p.slice('/media/'.length));
    }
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
