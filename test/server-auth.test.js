import test from 'node:test';
import assert from 'node:assert/strict';
import { safeEqual } from '../src/server/auth.js';

test('safeEqual compares strings in constant time and rejects non-strings', () => {
  assert.equal(safeEqual('pw', 'pw'), true);
  assert.equal(safeEqual('pw', 'pw2'), false);
  assert.equal(safeEqual('', 'pw'), false);
  assert.equal(safeEqual(undefined, 'pw'), false);
  assert.equal(safeEqual(123, '123'), false);
});
