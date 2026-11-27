// 会话 cookie（HMAC-SHA256 签名）、登录限流、常量时间比较。
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const COOKIE_NAME = 'fc_session';
export const SESSION_MS = 180 * 24 * 3600 * 1000;

/** 常量时间比较任意两个字符串（先 sha256 定长，避免长度泄露）。 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

const mac = (secret, payload) => createHmac('sha256', secret).update(payload).digest('base64url');

/**
 * 签发会话值：`v1.<exp>.<nonce>.<mac>`。
 * @param {string} secret
 * @param {number} [now]
 */
export function signSession(secret, now = Date.now()) {
  const payload = `v1.${now + SESSION_MS}.${randomBytes(9).toString('base64url')}`;
  return `${payload}.${mac(secret, payload)}`;
}

/**
 * @param {string} secret
 * @param {string|undefined} value
 * @param {number} [now]
 */
export function verifySession(secret, value, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 200) return false;
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const payload = parts.slice(0, 3).join('.');
  const expected = Buffer.from(mac(secret, payload));
  const got = Buffer.from(parts[3]);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return false;
  const exp = Number(parts[1]);
  return Number.isFinite(exp) && exp > now;
}

/** @param {string|undefined} header */
export function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * Set-Cookie 头。Path 取 X-Forwarded-Prefix（nginx 剥掉的前缀），https 时加 Secure。
 * @param {import('node:http').IncomingMessage} req
 * @param {string} value
 * @param {number} maxAgeSec  0 = 删除
 */
export function sessionCookie(req, value, maxAgeSec) {
  const prefix = String(req.headers['x-forwarded-prefix'] ?? '');
  const path = /^\/[\w\-./]*$/.test(prefix) ? prefix : '/';
  const secure = String(req.headers['x-forwarded-proto'] ?? '').toLowerCase() === 'https';
  return `${COOKIE_NAME}=${value}; Path=${path}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * 客户端 IP：只在直连来自本机（nginx）时信任转发头。X-Forwarded-For 取最后一跳（nginx 追加的那个）。
 * @param {import('node:http').IncomingMessage} req
 */
export function clientIp(req) {
  const remote = req.socket.remoteAddress ?? '';
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real) return real.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',').at(-1).trim();
  }
  return remote;
}

/** 每 IP 在窗口内最多失败 max 次。 */
export class LoginThrottle {
  constructor(max = 10, windowMs = 10 * 60 * 1000) {
    this.max = max;
    this.windowMs = windowMs;
    /** @type {Map<string, number[]>} */
    this.failures = new Map();
  }

  #recent(ip, now) {
    const list = (this.failures.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(ip, list);
    else this.failures.delete(ip);
    return list;
  }

  blocked(ip, now = Date.now()) {
    return this.#recent(ip, now).length >= this.max;
  }

  fail(ip, now = Date.now()) {
    const list = this.#recent(ip, now);
    list.push(now);
    this.failures.set(ip, list);
    // 防止被大量伪造 IP 撑爆内存
    if (this.failures.size > 10_000) for (const key of this.failures.keys()) this.#recent(key, now);
  }

  reset(ip) {
    this.failures.delete(ip);
  }
}
