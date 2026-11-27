// 采集端统一 HTTP：可选走代理、默认桌面 Chrome UA、超时、网络错误 / 5xx / 429 重试一次。
import { fetch as undiciFetch, ProxyAgent } from 'undici';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const DEFAULT_TIMEOUT_MS = 30_000;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** @param {string} url */
export function isLocalUrl(url) {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {Response} res */
function retryDelay(res, attempt) {
  const ra = Number(res?.headers.get('retry-after'));
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 10_000);
  return 1000 * 2 ** attempt;
}

/**
 * @param {any} rootConfig  collector.json
 * @returns {(url: string, init?: RequestInit & {proxy?: boolean, timeoutMs?: number}) => Promise<Response>}
 */
export function createFetch(rootConfig) {
  const proxyUrl = rootConfig?.proxy?.http;
  /** @type {ProxyAgent | undefined} */
  let agent;
  const getAgent = () => (agent ??= new ProxyAgent(proxyUrl));

  return async function fetch(url, init = {}) {
    const { proxy = false, timeoutMs = DEFAULT_TIMEOUT_MS, headers, signal, ...rest } = init;
    const h = new Headers(/** @type {any} */ (headers));
    if (!h.has('user-agent')) h.set('user-agent', DEFAULT_UA);
    const useProxy = proxy && proxyUrl && !isLocalUrl(url);
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const res = await undiciFetch(url, {
          ...rest,
          headers: h,
          signal: sig,
          ...(useProxy ? { dispatcher: getAgent() } : {}),
        });
        if ((res.status >= 500 || res.status === 429) && attempt === 0) {
          await res.body?.cancel().catch(() => {});
          await sleep(retryDelay(res, attempt));
          continue;
        }
        return /** @type {any} */ (res);
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        if (attempt === 0) await sleep(1000);
      }
    }
    throw lastErr;
  };
}
