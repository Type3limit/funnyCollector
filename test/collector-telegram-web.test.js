import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NeedsLoginError } from '../src/collector/errors.js';
import { fetchChannelWeb, htmlToText, parseChannelPage, parseCount } from '../src/collector/sources/telegram-web.js';

const html = readFileSync(new URL('./fixtures/collector-telegram-woshadiao.html', import.meta.url), 'utf8');
const page = parseChannelPage(html, 'woshadiao', '每日沙雕墙');
const byId = Object.fromEntries(page.items.map((it) => [it.sourceId, it]));

test('解析消息数与最小 id', () => {
  assert.equal(page.messages, 7);
  assert.equal(page.minId, 210838);
  // 211010「⚠️ #NSFW 提前预警」是纯文字提示，不算内容
  assert.deepEqual(Object.keys(byId).sort(), [
    'woshadiao/210838', 'woshadiao/210859', 'woshadiao/210864', 'woshadiao/210999', 'woshadiao/211008', 'woshadiao/211016',
  ]);
});

test('相册是一条，媒体按顺序、blured → sensitive', () => {
  const album = byId['woshadiao/210999'];
  assert.equal(album.url, 'https://t.me/woshadiao/210999');
  assert.equal(album.channel, '每日沙雕墙');
  assert.equal(album.media.length, 9);
  assert.ok(album.media.every((m) => m.kind === 'image' && m.url.startsWith('https://cdn1.telesco.pe/file/')));
  assert.equal(album.sensitive, true);
  assert.equal(album.author, '箱箱箱子📦 (阿治)');
  assert.equal(album.text, undefined);
});

test('via 行 → author，去掉投稿日期行和隐藏链接；表情回应 / 浏览数 / 时间', () => {
  const it = byId['woshadiao/211008'];
  assert.equal(it.author, '南北 绿豆');
  assert.equal(it.text, undefined);
  assert.equal(it.sensitive, undefined);
  assert.deepEqual(it.reactions, [
    { emoji: '😁', count: 57 }, { emoji: '😡', count: 10 }, { emoji: '❤', count: 1 }, { emoji: '🥰', count: 1 },
  ]);
  assert.deepEqual(it.metrics, { views: 2370 });
  assert.equal(it.publishedAt, Date.parse('2026-11-26T11:51:56+00:00'));
  assert.equal(it.media.length, 1);
  assert.match(it.media[0].url, /^https:\/\/cdn4\.telesco\.pe\/file\/.+\.jpg$/);
});

test('from … via … 行：via 作 author，保留 from 来源', () => {
  const it = byId['woshadiao/211016'];
  assert.equal(it.author, '鸭累鸭累');
  assert.equal(it.text, '你的账号已被暂停！\ngal.bigfatfish.cc\n#你的账号已被暂停 #Claude #AI\n\nfrom 小喵的ACG黄油 (重开版）');
  assert.ok(!it.text.includes('\u00ad'));
});

test('没有 via 时用签名；回复引用块不算进正文', () => {
  const it = byId['woshadiao/210838'];
  assert.equal(it.author, '🕓☝️🦌 🐳');
  assert.equal(it.text, '天不生我们NVIDIA万古如长夜，输给民主党一次不代表我会一直输给民主党，都是美国公民我原本没想降维打击');
  assert.equal(it.media.length, 1);
});

test('视频：src + 封面 + 时长；循环无时长的是 animation', () => {
  const v = byId['woshadiao/210864'].media[0];
  assert.equal(v.kind, 'video');
  assert.match(v.url, /^https:\/\/cdn\d\.telesco\.pe\/file\/.+\.mp4/);
  assert.match(v.posterUrl, /^https:\/\/cdn\d\.telesco\.pe\/file\/[\w-]+/);
  assert.equal(v.duration, 9);
  assert.equal(v.w, 640);
  const g = byId['woshadiao/210859'];
  assert.equal(g.media[0].kind, 'animation');
  assert.equal(g.media[0].duration, undefined);
  assert.equal(g.author, 'Eric');
  assert.equal(g.text, '洛圣都不养闲人这块（');
  assert.equal(g.sensitive, true);
});

test('parseCount / htmlToText', () => {
  assert.equal(parseCount('2.6K'), 2600);
  assert.equal(parseCount('1.2M'), 1200000);
  assert.equal(parseCount('57'), 57);
  assert.equal(parseCount(''), undefined);
  assert.equal(htmlToText('a<br/>b&amp;c<a href="x">\u00ad</a>&#33;'), 'a\nb&c!');
});

test('fetchChannelWeb：302 → NeedsLoginError', async () => {
  const ctx = { fetch: async () => new Response(null, { status: 302, headers: { location: 'https://t.me/wtmsd' } }), log() {} };
  await assert.rejects(fetchChannelWeb(/** @type {any} */ (ctx), 'wtmsd', '奇闻异录与沙雕时刻', 10), NeedsLoginError);
});

test('fetchChannelWeb：按 before 翻页并截到 maxPosts，最新在前', async () => {
  const urls = [];
  const ctx = {
    fetch: async (url) => {
      urls.push(url);
      return new Response(url.includes('before=') ? '<html></html>' : html, { status: 200 });
    },
    log() {},
  };
  const items = await fetchChannelWeb(/** @type {any} */ (ctx), 'woshadiao', '每日沙雕墙', 4);
  assert.deepEqual(items.map((i) => i.sourceId), ['woshadiao/211016', 'woshadiao/211008', 'woshadiao/210999', 'woshadiao/210864']);
  assert.deepEqual(urls, ['https://t.me/s/woshadiao']);
  const more = await fetchChannelWeb(/** @type {any} */ (ctx), 'woshadiao', '每日沙雕墙', 20);
  assert.equal(more.length, 6);
  assert.equal(urls.at(-1), 'https://t.me/s/woshadiao?before=210838');
});
