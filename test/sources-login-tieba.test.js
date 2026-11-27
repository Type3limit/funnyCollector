import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { abstractText, buildFrsForm, collect, isBlocked, mapFrs, signParams } from '../src/collector/sources/tieba.js';
import { NeedsLoginError } from '../src/collector/errors.js';

const frs = JSON.parse(readFileSync(new URL('./fixtures/sources-login-tieba-frs.json', import.meta.url), 'utf8'));

test('signParams：排序拼接 + tiebaclient!!! 的大写 md5', () => {
  // md5("a=1b=2tiebaclient!!!")
  assert.equal(signParams({ b: '2', a: '1' }), '42961B9881C2D7CB297E9498F9767789');
  const form = buildFrsForm('弱智');
  const params = Object.fromEntries(form);
  assert.equal(params.kw, '弱智');
  assert.equal(params.pn, '1');
  assert.equal(params.rn, '30');
  assert.match(params._client_version, /^12\./);
  const { sign, ...rest } = params;
  assert.equal(sign, signParams(rest));
  assert.match(sign, /^[0-9A-F]{32}$/);
  assert.equal(Object.fromEntries(buildFrsForm('弱智', 'BD')).BDUSS, 'BD');
});

test('mapFrs：跳过置顶 / 广告 / 直播，映射图片、视频、作者、指标', () => {
  const items = mapFrs(frs, '弱智');
  assert.deepEqual(
    items.map((i) => i.sourceId),
    ['11233963446', '10354221105', '11234000002'],
  );
  const [plain, pics, video] = items;
  assert.equal(plain.channel, '弱智吧');
  assert.equal(plain.url, 'https://tieba.baidu.com/p/11233963446');
  assert.equal(plain.title, '商家要回本，为什么还要买一送一，买一收一不就行了吗？');
  assert.equal(plain.author, '窑洞超人');
  assert.deepEqual(plain.metrics, { comments: 3, likes: 1, views: 80 });
  assert.equal(plain.publishedAt, 1795741573000);
  assert.deepEqual(plain.media, []);

  assert.equal(pics.author, '公孙闬');
  assert.equal(pics.media.length, 3);
  assert.equal(pics.media[0].kind, 'image');
  assert.match(pics.media[0].url, /^http:\/\/tiebapic\.baidu\.com\/forum\/w%3D960/);
  assert.ok(pics.media[0].w > 0 && pics.media[0].h > 0);
  assert.equal(pics.text, undefined); // 真实数据：abstract 只有一个空格

  assert.deepEqual(video.media, [
    {
      kind: 'video',
      url: 'http://tb-video.bdstatic.com/tieba-smallvideo-transcode/demo.mp4',
      w: 720,
      h: 1280,
      posterUrl: 'http://tiebapic.baidu.com/forum/pic/item/demo.jpg',
      duration: 15,
      size: 2345678,
    },
  ]);
  assert.equal(video.text, undefined);
});

test('abstractText / isBlocked', () => {
  assert.equal(abstractText([{ type: 0, text: '你好' }, { type: 2, text: '[表情]' }]), '你好[表情]');
  assert.equal(abstractText('  x '), 'x');
  assert.equal(isBlocked(403, null), true);
  assert.equal(isBlocked(200, { error_code: '110003', error_msg: '请登录' }), true);
  assert.equal(isBlocked(200, frs), false);
});

function fakeCtx(responder, config) {
  const calls = [];
  return {
    calls,
    ctx: {
      config,
      rootConfig: {},
      state: new Map(),
      secretsDir: '',
      log() {},
      fetch: async (url, init) => {
        const form = Object.fromEntries(init.body);
        calls.push({ url, form, cookie: init.headers.Cookie });
        const [status, body] = responder(form, calls.length);
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
      },
    },
  };
}

test('collect：匿名成功', async () => {
  const { ctx, calls } = fakeCtx(() => [200, frs], { forums: ['弱智吧'] });
  const items = await collect(ctx);
  assert.equal(items.length, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].form.kw, '弱智');
  assert.equal(calls[0].form.BDUSS, undefined);
});

test('collect：匿名被拦 → 带 BDUSS 重试', async () => {
  const { ctx, calls } = fakeCtx((form) => (form.BDUSS ? [200, frs] : [403, 'Forbidden']), { forums: ['弱智'], bduss: 'SECRET' });
  const items = await collect(ctx);
  assert.equal(items.length, 3);
  assert.equal(calls.at(-1).form.BDUSS, 'SECRET');
  assert.equal(calls.at(-1).cookie, 'BDUSS=SECRET');
});

test('collect：被拦且没有 BDUSS → NeedsLoginError', async () => {
  const { ctx } = fakeCtx(() => [200, { error_code: '1990055', error_msg: '请登录' }], { forums: ['弱智'] });
  await assert.rejects(collect(ctx), (err) => err instanceof NeedsLoginError && err.source === 'tieba' && /BDUSS/.test(err.hint));
});
