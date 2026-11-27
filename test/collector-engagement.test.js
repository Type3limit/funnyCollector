import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engagementPercentile, rawEngagement } from '../src/collector/engagement.js';
import { openState } from '../src/collector/state.js';

test('rawEngagement = ln(1 + 赞 + Σ回应 + 2×评论 + 币 + 分享)', () => {
  assert.equal(rawEngagement({ metrics: {} }), 0);
  assert.equal(
    rawEngagement({ metrics: { likes: 10, comments: 3, coins: 2, shares: 1, views: 9999 }, reactions: [{ count: 4 }, { count: 5 }] }),
    Math.log(1 + 10 + 9 + 6 + 2 + 1),
  );
  assert.equal(rawEngagement({ metrics: { likes: -5 } }), 0);
});

test('engagementPercentile：历史不足 10 条给 0.5，否则中位秩分位', () => {
  assert.equal(engagementPercentile(5, [1, 2, 3]), 0.5);
  const hist = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(engagementPercentile(0, hist), 0);
  assert.equal(engagementPercentile(11, hist), 1);
  assert.equal(engagementPercentile(5, hist), 0.45);
  assert.equal(engagementPercentile(5.5, hist), 0.5);
  assert.equal(engagementPercentile(3, Array(10).fill(3)), 0.5);
});

test('state：已见、KV、哈希、互动历史（每频道 300 条）、运行记录、30 天清理', () => {
  const st = openState(':memory:');
  const old = Date.now() - 31 * 24 * 3600_000;
  st.markSeen(['a'], old);
  st.markSeen(['b']);
  assert.ok(st.isSeen('a') && st.isSeen('b') && !st.isSeen('c'));
  const kv = st.kv('telegram');
  kv.set('cursor', { x: 1 });
  assert.deepEqual(kv.get('cursor'), { x: 1 });
  assert.equal(st.kv('x').get('cursor'), undefined);
  st.addImageHashes('p1', [0xffffffffffffffffn, 1n]);
  st.addImageHashes('p0', [7n], old);
  assert.deepEqual(st.recentImageHashes(), [0xffffffffffffffffn, 1n]);
  st.addTextHash('p1', 'abc');
  assert.ok(st.hasTextHash('abc') && !st.hasTextHash('zzz'));
  for (let i = 0; i < 305; i++) st.addEngagement('telegram/x', `p${i}`, i);
  const hist = st.engagementHistory('telegram/x');
  assert.equal(hist.length, 300);
  assert.equal(hist[0], 304);
  st.setRun('telegram', { last_run_at: 1 });
  st.setRun('telegram', { last_ok_at: 2, last_error: null });
  assert.deepEqual(st.getRun('telegram'), { last_run_at: 1, last_ok_at: 2, last_error: null });
  st.prune();
  assert.ok(!st.isSeen('a') && st.isSeen('b'));
  st.close();
});
