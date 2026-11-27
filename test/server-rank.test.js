import test from 'node:test';
import assert from 'node:assert/strict';
import { base, hot, prefAdj, weight } from '../src/server/rank.js';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} ≈ ${b}`);

test('weight = clamp(3(up+2fav−down)/(up+fav+down+5), −2, 2)', () => {
  assert.equal(weight(undefined), 0);
  assert.equal(weight({}), 0);
  close(weight({ up: 1 }), 0.5);
  close(weight({ up: 1, down: 1 }), 0);
  close(weight({ fav: 1 }), 1);
  close(weight({ up: 2, down: 1, fav: 1 }), (3 * 3) / 9);
  assert.equal(weight({ fav: 5 }), 2);
  assert.equal(weight({ down: 10 }), -2);
});

test('prefAdj = clamp(weight(channel) + mean(weight(tag)), −3, 3)', () => {
  assert.equal(prefAdj(undefined, []), 0);
  close(prefAdj({ up: 1 }, []), 0.5);
  close(prefAdj({ up: 1 }, [{ up: 1 }, { down: 1 }]), 0.5);
  close(prefAdj(undefined, [{ fav: 1 }, undefined]), 0.5);
  assert.equal(prefAdj({ fav: 100 }, [{ fav: 100 }]), 3);
  assert.equal(prefAdj({ down: 100 }, [{ down: 100 }]), -3);
});

test('base = max(0.1, funny + 2·engagement + prefAdj)', () => {
  close(base(7, 0.5, 1), 9);
  assert.equal(base(0, 0, -3), 0.1);
});

test('hot = ln(base) + ln2·hours/halfLife, orders like exponential decay', () => {
  assert.equal(hot(1, 0, 72), 0);
  close(hot(Math.E, 72 * 3_600_000, 72), 1 + Math.LN2);
  // 晚一个半衰期发布、base 一半的帖子，与早发布的同分
  const t = 1_764_000_000_000;
  close(hot(8, t, 72), hot(4, t + 72 * 3_600_000, 72));
  // 与 base·2^(t/H) 的序一致
  const pairs = [
    [9, t],
    [3, t + 100 * 3_600_000],
    [5, t + 30 * 3_600_000],
  ];
  const byHot = [...pairs].sort((a, b) => hot(b[0], b[1], 72) - hot(a[0], a[1], 72));
  const byDecay = [...pairs].sort((a, b) => b[0] * 2 ** ((b[1] - t) / 3_600_000 / 72) - a[0] * 2 ** ((a[1] - t) / 3_600_000 / 72));
  assert.deepEqual(byHot, byDecay);
});
