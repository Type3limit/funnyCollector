import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { dedupeText, dhashFromPixels, hamming, isDuplicate, normalizeText, textHash } from '../src/collector/dedupe.js';
import { computeDHash } from '../src/collector/media.js';

test('hamming', () => {
  assert.equal(hamming(0n, 0n), 0);
  assert.equal(hamming(0b1011n, 0b0001n), 2);
  assert.equal(hamming(0xffffffffffffffffn, 0n), 64);
});

test('dhashFromPixels：左 > 右记 1', () => {
  const desc = new Uint8Array(72);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) desc[y * 9 + x] = 255 - x * 20;
  assert.equal(dhashFromPixels(desc), 0xffffffffffffffffn);
  const asc = new Uint8Array(72);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) asc[y * 9 + x] = x * 20;
  assert.equal(dhashFromPixels(asc), 0n);
  assert.throws(() => dhashFromPixels(new Uint8Array(64)));
});

/** 渐变 + 色块的测试图 */
async function makeImage(w, h, { flip = false, block = '#ff0000' } = {}) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="g"><stop offset="0" stop-color="${flip ? '#fff' : '#000'}"/><stop offset="1" stop-color="${flip ? '#000' : '#fff'}"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/><rect x="${w / 4}" y="${h / 3}" width="${w / 3}" height="${h / 4}" fill="${block}"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test('computeDHash：缩放 / 重编码后仍相近，不同图相距很远', async () => {
  const a = await makeImage(800, 600);
  const aSmall = await sharp(a).resize(400).jpeg({ quality: 60 }).toBuffer();
  const b = await makeImage(800, 600, { flip: true, block: '#00ff00' });
  const [ha, hs, hb] = await Promise.all([computeDHash(a), computeDHash(aSmall), computeDHash(b)]);
  assert.ok(hamming(ha, hs) <= 6, `近似图距离 ${hamming(ha, hs)}`);
  assert.ok(hamming(ha, hb) > 20, `不同图距离 ${hamming(ha, hb)}`);
});

test('normalizeText / textHash', () => {
  assert.equal(normalizeText('Ｈｅｌｌｏ， 世界！ 😂 https://t.me/x #梗'), 'hello世界梗');
  assert.equal(textHash('太短了'), null);
  const h1 = textHash('今天老板说要请客，结果请的是客套话。');
  const h2 = textHash('今天老板说要请客 结果请的是客套话!!! 😅');
  assert.match(h1, /^[0-9a-f]{40}$/);
  assert.equal(h1, h2);
  assert.notEqual(h1, textHash('今天老板说要请客，结果请的是西北风。'));
  assert.equal(dedupeText({ title: 'T', text: 'x' }), 'T\nx');
});

test('isDuplicate：全部图片相近或文本已见', () => {
  const known = { imageHashes: [0n, 0xff00n], hasText: (h) => h === 'seen' };
  assert.equal(isDuplicate({ imageHashes: [0b111n], textHash: null }, known), 'image');
  // 只有一张相近，另一张是新的 → 不算重复
  assert.equal(isDuplicate({ imageHashes: [0b111n, 0xffffffff0000n], textHash: null }, known), false);
  assert.equal(isDuplicate({ imageHashes: [], textHash: 'seen' }, known), 'text');
  assert.equal(isDuplicate({ imageHashes: [], textHash: null }, known), false);
});
