// HTTP 小工具：JSON 响应、限长读请求体、带 Range / ETag 的文件发送。
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

export class HttpError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/** @param {import('node:http').ServerResponse} res */
export function sendJsonText(res, status, text, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text);
}

export const sendJson = (res, status, value, headers) => sendJsonText(res, status, JSON.stringify(value), headers);

/** @param {import('node:http').ServerResponse} res */
export function sendEmpty(res, status, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end();
}

/**
 * 逐块消费请求体；超过 max 抛 413（剩余数据由 drainRequest 处理）。
 * onChunk 返回 Promise 时暂停读取直到它完成（背压）。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} max
 * @param {(chunk: Buffer) => void|Promise<void>} onChunk
 * @returns {Promise<number>} 总字节数
 */
export function consumeBody(req, max, onChunk) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return Promise.reject(new HttpError(413, '请求体太大'));
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      req.off('data', onData).off('end', onEnd).off('error', finish).off('close', onClose);
      if (err) {
        req.pause();
        reject(err);
      } else resolve(size);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > max) return finish(new HttpError(413, '请求体太大'));
      let r;
      try {
        r = onChunk(chunk);
      } catch (err) {
        return finish(err);
      }
      if (r && typeof r.then === 'function') {
        req.pause();
        r.then(() => !done && req.resume(), finish);
      }
    };
    const onEnd = () => finish();
    const onClose = () => !req.complete && finish(new HttpError(400, '请求被中断'));
    req.on('data', onData).on('end', onEnd).on('error', finish).on('close', onClose);
  });
}

/**
 * 出错时把没读完的请求体读掉（≤ max 字节、≤ timeoutMs），这样客户端能收到错误响应而不是连接被重置。
 * @returns {Promise<boolean>} false = 太大 / 超时 / 断开，调用方应关闭连接
 */
export function drainRequest(req, max = 16 * 1024 * 1024, timeoutMs = 15_000) {
  if (req.complete) return Promise.resolve(true);
  if (req.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    let size = 0;
    const done = (ok) => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose);
      resolve(ok);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > max) done(false);
    };
    const onEnd = () => done(true);
    const onError = () => done(false);
    const onClose = () => done(req.complete);
    const timer = setTimeout(() => done(false), timeoutMs);
    req.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose);
    req.resume();
  });
}

/** 读整个 JSON 请求体。 */
export async function readJson(req, max) {
  const chunks = [];
  await consumeBody(req, max, (c) => void chunks.push(c));
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

/**
 * 解析单段 Range。undefined = 忽略（返回整文件），null = 不可满足（416）。
 * @param {string} header
 * @param {number} size
 * @returns {{start: number, end: number}|null|undefined}
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  let start;
  let end;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (suffix === 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (m[2] && Number(m[2]) < start) return undefined;
  }
  if (start >= size || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  return { start, end };
}

/** If-None-Match 是否命中。 */
function etagMatches(header, etag) {
  if (!header) return false;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v.replace(/^W\//, '') === bare;
  });
}

/**
 * 发送文件，支持 HEAD / Range(206/416) / If-None-Match(304)。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} file
 * @param {{contentType: string, cacheControl: string, etag?: string, headers?: Record<string, string>}} opts
 * @returns {Promise<boolean>} false = 文件不存在
 */
export async function sendFile(req, res, file, opts) {
  let st;
  try {
    st = await stat(file);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const etag = opts.etag ?? `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': opts.contentType,
    'Cache-Control': opts.cacheControl,
    ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
    ...opts.headers,
  };
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  let status = 200;
  let start = 0;
  let end = st.size - 1;
  const ifRange = req.headers['if-range'];
  if (req.headers.range && (!ifRange || ifRange === etag)) {
    const r = parseRange(req.headers.range, st.size);
    if (r === null) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    if (r) {
      status = 206;
      ({ start, end } = r);
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
  }
  headers['Content-Length'] = String(st.size === 0 ? 0 : end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) {
    res.end();
    return true;
  }
  try {
    await pipeline(createReadStream(file, { start, end }), res);
  } catch {
    // 客户端中途断开（视频拖动很常见），忽略
  }
  return true;
}
