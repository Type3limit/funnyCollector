import test from 'node:test';
import assert from 'node:assert/strict';
import { LoginThrottle, SESSION_MS, parseCookies, safeEqual, signSession, verifySession } from '../src/server/auth.js';

const SECRET = 'test-secret';

test('signed session verifies with the same secret', () => {
  const now = 1_764_000_000_000;
  const v = signSession(SECRET, now);
  assert.equal(verifySession(SECRET, v, now), true);
  assert.equal(verifySession(SECRET, v, now + SESSION_MS - 1), true);
  assert.equal(verifySession('other-secret', v, now), false);
});

test('session expires after 180 days', () => {
  const now = 1_764_000_000_000;
  const v = signSession(SECRET, now);
  assert.equal(SESSION_MS, 180 * 24 * 3600 * 1000);
  assert.equal(verifySession(SECRET, v, now + SESSION_MS), false);
  assert.equal(verifySession(SECRET, v, now + SESSION_MS + 1), false);
});

test('tampered or malformed sessions are rejected', () => {
  const now = 1_764_000_000_000;
  const v = signSession(SECRET, now);
  const [ver, exp, nonce, mac] = v.split('.');
  const flipped = `${mac.slice(0, -1)}${mac.at(-1) === 'A' ? 'B' : 'A'}`;
  assert.equal(verifySession(SECRET, [ver, String(Number(exp) + 1e12), nonce, mac].join('.'), now), false);
  assert.equal(verifySession(SECRET, [ver, exp, nonce, flipped].join('.'), now), false);
  assert.equal(verifySession(SECRET, [ver, exp, `${nonce}x`, mac].join('.'), now), false);
  assert.equal(verifySession(SECRET, [ver, exp, nonce, mac.slice(1)].join('.'), now), false);
  assert.equal(verifySession(SECRET, `v2.${exp}.${nonce}.${mac}`, now), false);
  for (const bad of [undefined, '', 'garbage', 'a.b.c.d', 'x'.repeat(500)]) assert.equal(verifySession(SECRET, bad, now), false);
});

test('safeEqual compares strings in constant time and rejects non-strings', () => {
  assert.equal(safeEqual('pw', 'pw'), true);
  assert.equal(safeEqual('pw', 'pw2'), false);
  assert.equal(safeEqual('', 'pw'), false);
  assert.equal(safeEqual(undefined, 'pw'), false);
  assert.equal(safeEqual(123, '123'), false);
});

test('parseCookies keeps the first occurrence', () => {
  assert.deepEqual(parseCookies('a=1; fc_session=v1.x.y.z; a=2'), { a: '1', fc_session: 'v1.x.y.z' });
  assert.deepEqual(parseCookies(undefined), {});
});

test('LoginThrottle blocks after 10 failures within 10 minutes', () => {
  const t = new LoginThrottle();
  const now = 1_000_000;
  for (let i = 0; i < 9; i++) t.fail('1.2.3.4', now + i);
  assert.equal(t.blocked('1.2.3.4', now + 10), false);
  t.fail('1.2.3.4', now + 10);
  assert.equal(t.blocked('1.2.3.4', now + 11), true);
  assert.equal(t.blocked('5.6.7.8', now + 11), false);
  assert.equal(t.blocked('1.2.3.4', now + 10 * 60 * 1000 + 11), false);
  t.fail('9.9.9.9', now);
  t.reset('9.9.9.9');
  assert.equal(t.failures.has('9.9.9.9'), false);
});
