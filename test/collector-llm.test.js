import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePost } from '../src/shared/post.js';
import { createJudge, extractJson, normalizeJudgement, parseJudgement, parseJudgementArray } from '../src/collector/llm.js';

const M = 'devin/swe-2-1';

test('extractJson：代码围栏、前后废话、think 块、尾逗号', () => {
  assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('好的，结果如下：{"a": "x}y", "b": [1, 2,],} 以上'), { a: 'x}y', b: [1, 2] });
  assert.deepEqual(extractJson('<think>{"draft": true}</think>[{"i": 0}]'), [{ i: 0 }]);
  assert.deepEqual(extractJson('{坏的 {"ok": true}'), { ok: true });
  assert.throws(() => extractJson('完全没有 JSON'));
  assert.throws(() => extractJson('{"a": 1'));
});

test('parseJudgement：完整输出', () => {
  const j = parseJudgement(
    '```json\n{"funny": 7.25, "category": "梗图", "tags": ["猫猫", "#迷惑行为"], "summary": "猫把自己卡在纸箱里还一脸无辜", "explain": "", "nsfw": 0, "gore": false, "politics": false, "tragedy": false, "ad": false}\n```',
    M,
  );
  assert.deepEqual(j, {
    funny: 7.3, category: '梗图', tags: ['猫猫', '迷惑行为'], summary: '猫把自己卡在纸箱里还一脸无辜', explain: '',
    nsfw: 0, gore: false, politics: false, tragedy: false, ad: false, model: M,
  });
});

test('normalizeJudgement：缺字段补默认、越界钳制、类型纠正', () => {
  const j = normalizeJudgement({ funny: '12', category: '神评论', tags: '沙雕，抽象、离谱 a b c d', nsfw: 5, ad: 'true', summary: 'x'.repeat(50), explain: 'y'.repeat(100) }, M);
  assert.equal(j.funny, 10);
  assert.equal(j.category, '其他');
  assert.deepEqual(j.tags, ['沙雕', '抽象', '离谱', 'a', 'b']);
  assert.equal(j.nsfw, 3);
  assert.equal(j.ad, true);
  assert.equal(j.gore, false);
  assert.equal(j.summary.length, 30);
  assert.equal(j.explain.length, 80);
  assert.equal(j.model, M);
  const k = normalizeJudgement({ funny: -1, category: '离谱新闻类' }, M);
  assert.equal(k.funny, 0);
  assert.equal(k.category, '离谱新闻');
  assert.deepEqual(k.tags, []);
  assert.equal(k.summary, '');
  assert.equal(k.nsfw, 0);
  assert.throws(() => normalizeJudgement({ category: '梗图' }, M), /funny/);
  assert.throws(() => normalizeJudgement({ funny: 'abc' }, M), /funny/);
  assert.throws(() => normalizeJudgement([], M));
});

test('判定结果能通过 validatePost', () => {
  const ai = parseJudgement('{"funny": 3}', M);
  const post = {
    id: 'hotlist:baidu:abc', source: 'hotlist', sourceId: 'baidu:abc', channel: '百度热搜', url: 'https://x.example/',
    media: [], metrics: {}, engagement: 0.5, publishedAt: 1, collectedAt: 2, ai,
  };
  assert.deepEqual(validatePost(post), []);
});

test('parseJudgementArray：按 i 对齐、无效项为 null、i 越界时按顺序', () => {
  const out = parseJudgementArray('[{"i": 2, "funny": 8}, {"i": 0, "funny": 1}, {"i": 1, "category": "梗图"}]', M, 3);
  assert.equal(out[0].funny, 1);
  assert.equal(out[1], null);
  assert.equal(out[2].funny, 8);
  const shifted = parseJudgementArray('[{"i": 30, "funny": 2}, {"i": 31, "funny": 4}]', M, 2);
  assert.deepEqual(shifted.map((x) => x.funny), [2, 4]);
  const wrapped = parseJudgementArray('{"items": [{"funny": 5}]}', M, 2);
  assert.equal(wrapped[0].funny, 5);
  assert.equal(wrapped[1], null);
  assert.throws(() => parseJudgementArray('nope', M, 1));
});

test('createJudge：发请求、无效输出重试一次；批量漏项补判', async () => {
  const calls = [];
  const replies = ['我觉得挺好笑的', '{"funny": 6, "category": "梗图"}'];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), init });
    return new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() } }] }));
  };
  const judge = createJudge({ llm: { baseUrl: 'http://127.0.0.1:3425/v1/', model: M, concurrency: 1, timeoutMs: 1000 } }, { fetch });
  const j = await judge.judge({ channel: '每日沙雕墙', url: 'https://t.me/x/1', text: '好笑', media: [{ kind: 'image' }], metrics: {}, publishedAt: 0, sourceId: 'x/1' }, ['data:image/jpeg;base64,AA==']);
  assert.equal(j.funny, 6);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(calls[0].init.timeoutMs, 1000);
  assert.equal(calls[0].init.headers.authorization, undefined);
  const user = calls[0].body.messages[1].content;
  assert.equal(user[1].image_url.url, 'data:image/jpeg;base64,AA==');

  replies.push('[{"i": 0, "funny": 1}]', '[{"i": 0, "funny": 7}]');
  const titles = await judge.judgeTitles([
    { channel: '知乎热榜', title: 'a', media: [], metrics: {}, publishedAt: 0, sourceId: 'a', url: 'https://a' },
    { channel: '知乎热榜', title: 'b', media: [], metrics: {}, publishedAt: 0, sourceId: 'b', url: 'https://b' },
  ]);
  assert.deepEqual(titles.map((t) => t.funny), [1, 7]);
  assert.match(calls.at(-1).body.messages[1].content, /0\. 【知乎热榜】b/);
});
