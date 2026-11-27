// 去重：图片 64 位 dHash（汉明距离）+ 归一化文本哈希。纯函数。
import { createHash } from 'node:crypto';

export const HAMMING_MAX = 6;
export const TEXT_MIN_LEN = 12;

/**
 * 由 9×8 灰度像素（行优先，72 字节）算 dHash：每行相邻像素左 > 右记 1。
 * @param {Uint8Array} pixels
 * @returns {bigint}
 */
export function dhashFromPixels(pixels) {
  if (pixels.length !== 72) throw new Error(`dHash 需要 9×8 灰度像素，实际 ${pixels.length}`);
  let h = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      h = (h << 1n) | (pixels[y * 9 + x] > pixels[y * 9 + x + 1] ? 1n : 0n);
    }
  }
  return h;
}

/** @param {bigint} a @param {bigint} b */
export function hamming(a, b) {
  let x = a ^ b;
  let n = 0;
  while (x) {
    x &= x - 1n;
    n++;
  }
  return n;
}

/**
 * 文本归一化：NFKC、小写、去链接 / #标签符号 / 空白 / 标点 / emoji，只留文字和数字。
 * @param {string} text
 */
export function normalizeText(text) {
  return (text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * 归一化后 ≥ 12 字才给哈希，否则 null（太短的文本不参与去重）。
 * @param {string} text
 */
export function textHash(text) {
  const norm = normalizeText(text);
  if ([...norm].length < TEXT_MIN_LEN) return null;
  return createHash('sha1').update(norm).digest('hex');
}

/** 参与文本去重的内容：标题 + 正文 @param {{title?: string, text?: string}} item */
export function dedupeText(item) {
  return [item.title, item.text].filter(Boolean).join('\n');
}

/**
 * 全部图片都和已知图片相近，或文本哈希已出现过 → 重复。
 * @param {{imageHashes: bigint[], textHash: string|null}} cand
 * @param {{imageHashes: bigint[], hasText: (h: string) => boolean}} known
 * @returns {false | 'image' | 'text'}
 */
export function isDuplicate(cand, known) {
  if (
    cand.imageHashes.length > 0 &&
    cand.imageHashes.every((h) => known.imageHashes.some((k) => hamming(h, k) <= HAMMING_MAX))
  ) {
    return 'image';
  }
  if (cand.textHash && known.hasText(cand.textHash)) return 'text';
  return false;
}
