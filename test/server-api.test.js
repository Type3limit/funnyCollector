import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server/app.js';

const TEMPLATE = JSON.parse(readFileSync(new URL('./fixtures/server-post.json', import.meta.url), 'utf8'));
const TOKEN = 'ingest-token';
const PASSWORD = 'view-pass';
const T0 = 1_764_200_000_000;
const HOUR = 3_600_000;

let app;
let dataDir;
let baseUrl;
let cookie;

/** 由模板生成一条合法 Post。 */
function makePost(n, { channel = '每日沙雕墙', publishedAt = T0 + n * HOUR, ai = {}, ...rest } = {}) {
  const sourceId = `${channel === '每日沙雕墙' ? 'woshadiao' : 'chan'}-${encodeURIComponent(channel)}/${n}`;
  return {
    ...structuredClone(TEMPLATE),
    id: `telegram:${sourceId}`,
    sourceId,
    channel,
    url: `https://t.me/x/${n}`,
    publishedAt,
    ...rest,
    ai: { ...structuredClone(TEMPLATE.ai), ...ai },
  };
}

const req = (p, opts = {}) => fetch(baseUrl + p, opts);
const ingestHeaders = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

async function ingest(posts) {
  const res = await req('/api/ingest/posts', { method: 'POST', headers: ingestHeaders, body: JSON.stringify({ posts }) });
  assert.equal(res.status, 200);
  return res.json();
}

async function view(p, opts = {}) {
  return req(p, { ...opts, headers: { Cookie: cookie, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...opts.headers } });
}

async function feed(query) {
  const res = await view(`/api/feed?${new URLSearchParams(query)}`);
  assert.equal(res.status, 200);
  return res.json();
}

const ids = (items) => items.map((i) => i.id);
const post = (p, body) => view(p, { method: 'POST', body: JSON.stringify(body) });
const tick = () => new Promise((r) => setTimeout(r, 30));

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'fc-server-test-'));
  app = createApp({
    dataDir,
    viewPassword: PASSWORD,
    ingestToken: TOKEN,
    cookieSecret: 'cookie-secret',
    hotDebounceMs: 0,
    log: { log() {}, error() {} },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

test('viewer endpoints need a session; static pages do not', async () => {
  for (const p of ['/api/feed', '/api/me', '/api/channels', '/api/stats', `/media/${'a'.repeat(40)}.webp`]) {
    const res = await req(p);
    assert.equal(res.status, 401, p);
    assert.equal(typeof (await res.json()).error, 'string');
  }
  assert.equal((await req('/api/seen', { method: 'POST', body: '{"ids":[]}' })).status, 401);
  const page = await req('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const etag = page.headers.get('etag');
  assert.ok(etag);
  await page.arrayBuffer();
  assert.equal((await req('/', { headers: { 'If-None-Match': etag } })).status, 304);
  assert.equal((await req('/app.js')).status, 200);
  assert.equal((await req('/../package.json')).status, 404);
  assert.equal((await req('/%2e%2e%2fpackage.json')).status, 404);
});

test('login: wrong password 401, right password sets cookie, throttle 429', async () => {
  const bad = await req('/api/login', { method: 'POST', body: JSON.stringify({ password: 'nope' }) });
  assert.equal(bad.status, 401);
  const ok = await req('/api/login', {
    method: 'POST',
    body: JSON.stringify({ password: PASSWORD }),
    headers: { 'X-Forwarded-Prefix': '/fun', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(ok.status, 204);
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /^fc_session=v1\./);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /Path=\/fun;/);
  assert.match(setCookie, /Max-Age=15552000/);
  cookie = setCookie.split(';')[0];
  assert.equal((await view('/api/me')).status, 200);
  assert.equal((await req('/api/me', { headers: { Cookie: `${cookie}x` } })).status, 401);

  const attacker = { 'X-Real-IP': '10.9.9.9' };
  for (let i = 0; i < 10; i++) {
    const r = await req('/api/login', { method: 'POST', headers: attacker, body: JSON.stringify({ password: `x${i}` }) });
    assert.equal(r.status, 401);
  }
  const blocked = await req('/api/login', { method: 'POST', headers: attacker, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(blocked.status, 429);
});

test('ingest needs the bearer token', async () => {
  const res = await req('/api/ingest/posts', { method: 'POST', body: '{"posts":[]}' });
  assert.equal(res.status, 401);
  const wrong = await req('/api/ingest/posts', { method: 'POST', headers: { Authorization: 'Bearer nope' }, body: '{"posts":[]}' });
  assert.equal(wrong.status, 401);
});

test('media: sha mismatch 400, then 201, then 200; HEAD; Range 206; 304; 416', async () => {
  const bytes = Buffer.from('0123456789abcdefghij'.repeat(10));
  const sha = createHash('sha1').update(bytes).digest('hex');
  const name = `${sha}.mp4`;
  const wrongName = `${createHash('sha1').update('other').digest('hex')}.mp4`;
  const put = (n, body = bytes) => req(`/api/ingest/media/${n}`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}` }, body });

  const mismatch = await put(wrongName);
  assert.equal(mismatch.status, 400);
  assert.match((await mismatch.json()).error, /sha1/);
  assert.equal((await req(`/api/ingest/media/${wrongName}`, { method: 'HEAD', headers: ingestHeaders })).status, 404);
  assert.equal((await put('evil.exe')).status, 400);
  assert.equal((await put(name)).status, 201);
  assert.equal((await put(name)).status, 200);
  assert.equal((await req(`/api/ingest/media/${name}`, { method: 'HEAD', headers: ingestHeaders })).status, 200);

  const full = await view(`/media/${name}`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(full.headers.get('etag'), `"${sha}"`);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);

  const part = await view(`/media/${name}`, { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${bytes.length}`);
  assert.equal(part.headers.get('content-length'), '10');
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), 'abcdefghij');

  const tail = await view(`/media/${name}`, { headers: { Range: 'bytes=-5' } });
  assert.equal(tail.status, 206);
  assert.equal(Buffer.from(await tail.arrayBuffer()).toString(), 'fghij');

  const open = await view(`/media/${name}`, { headers: { Range: 'bytes=195-' } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), `bytes 195-199/${bytes.length}`);
  await open.arrayBuffer();

  assert.equal((await view(`/media/${name}`, { headers: { Range: 'bytes=500-' } })).status, 416);
  assert.equal((await view(`/media/${name}`, { headers: { 'If-None-Match': `"${sha}"` } })).status, 304);
  assert.equal((await view(`/media/${'b'.repeat(40)}.webp`)).status, 404);
  assert.equal((await view('/media/..%2f..%2fpackage.json')).status, 404);
});

test('post validation rejects bad posts and upserts good ones', async () => {
  const good = makePost(1000, { channel: '校验频道' });
  const noAi = { ...makePost(1001, { channel: '校验频道' }), ai: undefined };
  const badId = { ...makePost(1002, { channel: '校验频道' }), id: 'telegram:wrong' };
  const badMedia = makePost(1003, { channel: '校验频道', media: [{ kind: 'image', file: '../x.webp' }] });
  const r = await ingest([good, noAi, badId, badMedia, null, 'str']);
  assert.equal(r.upserted, 1);
  assert.equal(r.rejected.length, 5);
  assert.deepEqual(r.rejected.slice(0, 3).map((x) => x.id), [noAi.id, 'telegram:wrong', badMedia.id]);
  for (const x of r.rejected) assert.ok(x.errors.length > 0);

  const raw = await req('/api/ingest/posts', { method: 'POST', headers: ingestHeaders, body: '{not json' });
  assert.equal(raw.status, 400);
  const shape = await req('/api/ingest/posts', { method: 'POST', headers: ingestHeaders, body: '{"posts":{}}' });
  assert.equal(shape.status, 400);
  const big = await req('/api/ingest/posts', { method: 'POST', headers: ingestHeaders, body: `{"posts":[],"pad":"${'x'.repeat(9 * 1024 * 1024)}"}` });
  assert.equal(big.status, 413);
  // 服务还活着
  assert.equal((await view('/api/me')).status, 200);
});

test('feed tabs, nsfw filter and hidden exclusion', async () => {
  const ch = '过滤频道';
  const posts = {
    funny: makePost(1, { channel: ch, ai: { funny: 8 } }),
    meh: makePost(2, { channel: ch, ai: { funny: 3 } }),
    porn: makePost(3, { channel: ch, ai: { funny: 9, nsfw: 2 } }),
    spicy: makePost(4, { channel: ch, ai: { funny: 6, nsfw: 1 } }),
    ad: makePost(5, { channel: ch, ai: { funny: 9, ad: true } }),
    gore: makePost(6, { channel: ch, ai: { funny: 9, gore: true } }),
  };
  const r = await ingest(Object.values(posts));
  assert.equal(r.upserted, 6);
  const q = { source: 'telegram', channel: ch };

  const best = await feed({ ...q, tab: 'best' });
  assert.deepEqual(new Set(ids(best.items)), new Set([posts.funny.id, posts.spicy.id]));
  assert.equal(best.nextCursor, null);
  const first = best.items.find((i) => i.id === posts.funny.id);
  assert.deepEqual(first.feedback, { up: false, down: false, fav: false });
  assert.equal(first.seen, false);
  assert.equal(first.text, posts.funny.text);

  const bestNsfw = await feed({ ...q, tab: 'best', nsfw: '1' });
  assert.deepEqual(new Set(ids(bestNsfw.items)), new Set([posts.funny.id, posts.spicy.id, posts.porn.id]));

  const latest = await feed({ ...q, tab: 'latest' });
  assert.deepEqual(ids(latest.items), [posts.spicy.id, posts.meh.id, posts.funny.id]);
  const latestNsfw = await feed({ ...q, tab: 'latest', nsfw: '1' });
  assert.deepEqual(ids(latestNsfw.items), [posts.spicy.id, posts.porn.id, posts.meh.id, posts.funny.id]);

  assert.deepEqual((await feed({ ...q, tab: 'fav' })).items, []);
  assert.equal((await post('/api/feedback', { id: posts.meh.id, action: 'fav' })).status, 204);
  assert.equal((await post('/api/feedback', { id: posts.funny.id, action: 'fav' })).status, 204);
  const fav = await feed({ ...q, tab: 'fav' });
  assert.deepEqual(new Set(ids(fav.items)), new Set([posts.meh.id, posts.funny.id]));
  assert.ok(fav.items.every((i) => i.feedback.fav));
  assert.equal((await post('/api/feedback', { id: posts.meh.id, action: 'unfav' })).status, 204);
  assert.deepEqual(ids((await feed({ ...q, tab: 'fav' })).items), [posts.funny.id]);

  const channels = await (await view('/api/channels')).json();
  const mine = channels.find((c) => c.channel === ch);
  assert.deepEqual(mine, { source: 'telegram', channel: ch, total: 3, unseen: 3 });
  const channelsNsfw = await (await view('/api/channels?nsfw=1')).json();
  assert.equal(channelsNsfw.find((c) => c.channel === ch).total, 4);

  for (const bad of ['tab=nope', 'limit=0', 'limit=abc', 'cursor=zzz', `tab=best&cursor=${Buffer.from('["latest",1,"x"]').toString('base64url')}`]) {
    const res = await view(`/api/feed?${bad}`);
    assert.equal(res.status, 400, bad);
    assert.equal(typeof (await res.json()).error, 'string');
  }
});

test('cursor pagination returns every post exactly once', async () => {
  const ch = '分页频道';
  const posts = [];
  for (let i = 0; i < 25; i++) {
    // 每 3 条同一发布时间、同一分数，考验 id 作为次序键
    posts.push(makePost(100 + i, { channel: ch, publishedAt: T0 + Math.floor(i / 3) * HOUR, ai: { funny: 5 + (i % 3 === 0 ? 0 : 2) } }));
  }
  await ingest(posts);
  for (const tab of ['latest', 'best']) {
    const got = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = await feed({ tab, channel: ch, limit: '4', ...(cursor ? { cursor } : {}) });
      got.push(...ids(page.items));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    assert.equal(got.length, 25, tab);
    assert.equal(new Set(got).size, 25, tab);
    assert.equal(pages, 7, tab);
  }
  const latest = (await feed({ tab: 'latest', channel: ch, limit: '100' })).items;
  for (let i = 1; i < latest.length; i++) {
    const a = latest[i - 1];
    const b = latest[i];
    assert.ok(a.publishedAt > b.publishedAt || (a.publishedAt === b.publishedAt && a.id < b.id));
  }
});

test('feedback and seen reshape best; upsert keeps feedback/seen', async () => {
  const mk = (n, channel) => makePost(n, { channel, publishedAt: T0, ai: { funny: 6, tags: [`tag-${channel}`] }, engagement: 0.5 });
  const a1 = mk(1, '甲');
  const a2 = mk(2, '甲');
  const b1 = mk(1, '乙');
  const b2 = mk(2, '乙');
  await ingest([a1, a2, b1, b2]);
  const order = async () => ids((await feed({ tab: 'best', limit: '100' })).items).filter((id) => [a1, a2, b1, b2].some((p) => p.id === id));
  // 同分同时间：按 id 升序
  assert.deepEqual(await order(), [a1.id, a2.id, b1.id, b2.id].sort());

  // 点「好笑」给乙 → 乙频道权重上升，乙的帖子排到前面
  assert.equal((await post('/api/feedback', { id: b1.id, action: 'up' })).status, 204);
  await tick();
  assert.deepEqual((await order()).slice(0, 2).sort(), [b1.id, b2.id].sort());
  // 「不好笑」与「好笑」互斥；clear 清掉
  assert.equal((await post('/api/feedback', { id: b1.id, action: 'down' })).status, 204);
  let item = (await feed({ tab: 'latest', channel: '乙', limit: '10' })).items.find((i) => i.id === b1.id);
  assert.deepEqual(item.feedback, { up: false, down: true, fav: false });
  await tick();
  assert.deepEqual((await order()).slice(2).sort(), [b1.id, b2.id].sort());
  assert.equal((await post('/api/feedback', { id: b1.id, action: 'clear' })).status, 204);
  assert.equal((await post('/api/feedback', { id: b1.id, action: 'up' })).status, 204);
  await tick();

  // 已读的帖子不再出现在精选里
  assert.equal((await post('/api/seen', { ids: [b1.id, 'telegram:does-not-exist'] })).status, 204);
  const afterSeen = await order();
  assert.ok(!afterSeen.includes(b1.id));
  assert.equal(afterSeen[0], b2.id);

  // 重新 ingest（内容更新）后，seen / 反馈都保留
  await ingest([{ ...b1, text: '更新后的文字' }]);
  item = (await feed({ tab: 'latest', channel: '乙', limit: '10' })).items.find((i) => i.id === b1.id);
  assert.equal(item.text, '更新后的文字');
  assert.equal(item.seen, true);
  assert.deepEqual(item.feedback, { up: true, down: false, fav: false });

  for (const bad of [{ id: b1.id, action: 'love' }, { action: 'up' }, null]) {
    assert.equal((await post('/api/feedback', bad)).status, 400);
  }
  assert.equal((await post('/api/feedback', { id: 'telegram:missing', action: 'up' })).status, 404);
  assert.equal((await post('/api/seen', { ids: 'x' })).status, 400);

  const stats = await (await view('/api/stats')).json();
  assert.ok(stats.posts > 0);
  assert.ok(stats.unseen > 0);
  assert.equal(typeof stats.lastIngestAt, 'number');
  assert.equal(stats.bySource.telegram, stats.posts);
});

test('retention drops old non-favourite posts and orphan media', async () => {
  const now = Date.now();
  const old = makePost(1, { channel: '保留频道', publishedAt: now - 40 * 24 * HOUR });
  const oldFav = makePost(2, { channel: '保留频道', publishedAt: now - 40 * 24 * HOUR });
  const fresh = makePost(3, { channel: '保留频道', publishedAt: now - HOUR });
  await ingest([old, oldFav, fresh]);
  await post('/api/feedback', { id: oldFav.id, action: 'fav' });

  const mediaDir = path.join(dataDir, 'media');
  const orphanOld = path.join(mediaDir, `${'c'.repeat(40)}.webp`);
  const orphanNew = path.join(mediaDir, `${'d'.repeat(40)}.webp`);
  await writeFile(orphanOld, 'x');
  await writeFile(orphanNew, 'x');
  const past = new Date(now - 48 * HOUR);
  await utimes(orphanOld, past, past);

  const r = await app.runRetention(now);
  assert.ok(r.deletedPosts >= 1);
  const left = ids((await feed({ tab: 'latest', channel: '保留频道', limit: '10' })).items);
  assert.deepEqual(new Set(left), new Set([oldFav.id, fresh.id]));
  await assert.rejects(stat(orphanOld));
  await stat(orphanNew);
});

test('logout clears the cookie', async () => {
  const res = await view('/api/logout', { method: 'POST' });
  assert.equal(res.status, 204);
  assert.match(res.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await req('/api/nope')).status, 404);
  assert.equal((await req('/api/login', { method: 'GET' })).status, 405);
});
