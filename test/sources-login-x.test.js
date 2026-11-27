import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collect, instructionsOf, mapTimeline } from '../src/collector/sources/x.js';
import { extractQueryIds, findScriptUrls, QUERY_ID_CANDIDATES } from '../src/collector/sources/x/graphql.js';
import { NeedsLoginError } from '../src/collector/errors.js';

const search = JSON.parse(readFileSync(new URL('./fixtures/sources-login-x-search.json', import.meta.url), 'utf8'));

test('mapTimeline：照片 / 视频 / note_tweet / 转推原推，去推广', () => {
  const items = mapTimeline(instructionsOf(search.data), 'X·沙雕');
  assert.deepEqual(
    items.map((i) => i.sourceId),
    ['1861000000000000001', '1861000000000000002', '1861000000000000003', '1861000000000000005'],
  );
  const [photo, video, note, gif] = items;

  assert.deepEqual(photo, {
    sourceId: '1861000000000000001',
    channel: 'X·沙雕',
    url: 'https://x.com/shadiao_bot/status/1861000000000000001',
    author: '@shadiao_bot',
    media: [
      { kind: 'image', url: 'https://pbs.twimg.com/media/GdPhOtO1xYz.jpg?name=large', w: 1170, h: 1560 },
      { kind: 'image', url: 'https://pbs.twimg.com/media/GdPhOtO2aBc.png?name=large', w: 800, h: 600 },
    ],
    metrics: { likes: 5321, shares: 412, comments: 87, views: 123456 },
    publishedAt: Date.UTC(2026, 10, 26, 8, 15, 30),
    text: '猫：我只是轻轻碰了一下 & 杯子自己掉的',
  });

  assert.equal(video.author, '@VideoDaily');
  assert.equal(video.sensitive, true);
  assert.equal(video.text, '这狗子的表情绝了');
  assert.deepEqual(video.media, [
    {
      kind: 'video',
      url: 'https://video.twimg.com/ext_tw_video/1861000000000000201/pu/vid/avc1/720x1280/high.mp4',
      posterUrl: 'https://pbs.twimg.com/ext_tw_video_thumb/1861000000000000201/pu/img/thumb.jpg',
      w: 720,
      h: 1280,
      duration: 15,
    },
  ]);

  assert.equal(
    note.text,
    '今天去面试，面试官问我最大的缺点是什么。\n\n我说：太诚实。\n\n他说：我不觉得这是缺点。\n\n我说：我不在乎你怎么觉得。\n\n详情见 https://example.com/story',
  );
  assert.deepEqual(note.media, []);
  assert.equal(note.metrics.views, undefined);

  assert.equal(gif.url, 'https://x.com/gifmaster/status/1861000000000000005');
  assert.equal(gif.media[0].kind, 'animation');
  assert.equal(gif.media[0].url, 'https://video.twimg.com/tweet_video/GifThumb.mp4');
  assert.equal(gif.text, '循环播放停不下来');
});

test('extractQueryIds / findScriptUrls', () => {
  const js =
    'e.exports={queryId:"NEWsearchID_1",operationName:"SearchTimeline",operationType:"query"};' +
    'x={operationName:"UserTweets",queryId:"NEWuserTweets-2"};import("./assets/AbC123.js")';
  const found = extractQueryIds(js, new Set(['SearchTimeline', 'UserTweets', 'UserByScreenName']), {});
  assert.deepEqual(found, { SearchTimeline: 'NEWsearchID_1', UserTweets: 'NEWuserTweets-2' });
  assert.deepEqual(findScriptUrls(js, 'https://abs.twimg.com/x-web/x-web/entry.js'), ['https://abs.twimg.com/x-web/x-web/assets/AbC123.js']);
});

function fakeCtx(config, responder) {
  const calls = [];
  const state = new Map();
  return {
    calls,
    ctx: {
      config,
      rootConfig: {},
      state: { get: (k) => state.get(k), set: (k, v) => state.set(k, v) },
      secretsDir: '',
      log() {},
      fetch: async (url, init = {}) => {
        calls.push({ url, init });
        const [status, body] = responder(url, init, calls.length);
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
      },
    },
  };
}

test('collect：缺 Cookie → NeedsLoginError', async () => {
  const { ctx } = fakeCtx({ queries: ['x'] }, () => [500, '']);
  await assert.rejects(collect(ctx), (err) => err instanceof NeedsLoginError && err.source === 'x' && /auth_token/.test(err.hint));
});

test('collect：请求头带 bearer / csrf / cookie，走代理，queryId 404 换下一个', async () => {
  const [first, second] = QUERY_ID_CANDIDATES.SearchTimeline;
  const { ctx, calls } = fakeCtx({ authToken: 'AT', ct0: 'CT', queries: ['沙雕'] }, (url) =>
    url.includes(`/${first}/`) ? [404, ''] : [200, search],
  );
  const items = await collect(ctx);
  assert.equal(items.length, 4);
  assert.equal(items[0].channel, 'X·沙雕');
  assert.equal(calls.length, 2);
  const { url, init } = calls[1];
  assert.ok(url.startsWith(`https://x.com/i/api/graphql/${second}/SearchTimeline?`));
  assert.deepEqual(JSON.parse(new URL(url).searchParams.get('variables')), {
    rawQuery: '沙雕',
    count: 20,
    querySource: 'typed_query',
    product: 'Top',
  });
  assert.equal(init.method, 'POST');
  assert.equal(init.proxy, true);
  assert.match(init.headers.authorization, /^Bearer AAAA/);
  assert.equal(init.headers['x-csrf-token'], 'CT');
  assert.equal(init.headers.cookie, 'auth_token=AT; ct0=CT');
  assert.ok(JSON.parse(init.body).features.longform_notetweets_consumption_enabled);
});

test('collect：features 缺项自动补上重试；用户时间线', async () => {
  const userTweets = { data: { user: { result: { timeline: { timeline: search.data.search_by_raw_query.search_timeline.timeline } } } } };
  const { ctx, calls } = fakeCtx({ authToken: 'AT', ct0: 'CT', users: ['@VideoDaily'] }, (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/UserByScreenName')) {
      const feats = JSON.parse(u.searchParams.get('features'));
      if (!('brand_new_feature' in feats)) {
        return [400, { errors: [{ message: 'The following features cannot be null: brand_new_feature' }] }];
      }
      return [200, { data: { user: { result: { rest_id: '777' } } } }];
    }
    assert.equal(JSON.parse(u.searchParams.get('variables')).userId, '777');
    return [200, userTweets];
  });
  const items = await collect(ctx);
  assert.equal(items.length, 4);
  assert.equal(items[0].channel, 'X·@VideoDaily');
  assert.equal(calls.length, 3);
  assert.deepEqual(ctx.state.get('userIds'), { videodaily: '777' });
});

test('collect：401 → NeedsLoginError', async () => {
  const { ctx } = fakeCtx({ authToken: 'AT', ct0: 'CT', queries: ['q'] }, () => [401, '{}']);
  await assert.rejects(collect(ctx), NeedsLoginError);
});

test('collect：Cookie 失效时 200 + DenyLoggedOutUsers → NeedsLoginError（真实响应形状）', async () => {
  const body = {
    data: { search_by_raw_query: { search_timeline: {} } },
    errors: [
      {
        kind: 'Validation',
        name: 'InvalidArgument',
        message: 'InvalidArgument: ProductDisabled: Closed gate stopped execution of the pipeline (TopTabSrpDenyLoggedOutUsers)',
      },
    ],
  };
  const { ctx } = fakeCtx({ authToken: 'AT', ct0: 'CT', queries: ['q'] }, () => [200, body]);
  await assert.rejects(collect(ctx), NeedsLoginError);
});
