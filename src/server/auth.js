// ingest token 的常量时间比较（查看端公开，无会话）。
import { createHash, timingSafeEqual } from 'node:crypto';

/** 常量时间比较任意两个字符串（先 sha256 定长，避免长度泄露）。 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
