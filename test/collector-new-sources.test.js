import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect as collectBilibili } from '../src/collector/sources/bilibili.js';
import { collect as collectDouban, mapTopic, parseDoubanTime } from '../src/collector/sources/douban.js';
import * as hotlist from '../src/collector/sources/hotlist.js';
import {
  collect as collectHupu,
  extractHtmlContent,
  mapThread,
  parseRelativeTime,
  parseThreadPage,
} from '../src/collector/sources/hupu.js';
import { collect as collectLemmy, isImageUrl, mapPost } from '../src/collector/sources/lemmy.js';
import { collect as collectTelegram } from '../src/collector/sources/telegram.js';

test('虎扑时间、HTML 正文、__NEXT_DATA__ 与 collect 解析', async () => {
  const now = Date.parse('2026-11-27T16:00:00+08:00');
  assert.equal(parseRelativeTime('刚刚', now), now);
  assert.equal(parseRelativeTime('10分钟前', now), now - 600_000);
  assert.equal(parseRelativeTime('2小时前', now), now - 7_200_000);
  assert.equal(parseRelativeTime('2026-11-20', now), Date.parse('2026-11-20T12:00:00+08:00'));

  const content = extractHtmlContent(
    '<p>第一行</p><p><img data-origin="//i5.hoopchina.com.cn/a.jpg" src="https://i5.hoopchina.com.cn/thumb.jpg"></p><img src="https://i1.hoopchina.com.cn/emotion/1.png">',
  );
  assert.equal(content.text, '第一行');
  assert.deepEqual(content.media, [{ kind: 'image', url: 'https://i5.hoopchina.com.cn/a.jpg' }]);

  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        threadInfo: {
          t_detail: {
            tid: 123,
            title: '哈基米大王',
            content: '<p>正文内容</p><img src="https://i5.hoopchina.com.cn/cat.jpg">',
            hits: '999',
            rcmd: '12',
            replies: '45',
            share: '6',
            user: { username: 'JR1' },
          },
        },
        initialRepliesData: {
          lightReplies: [
            { content: '<p>亮评2</p>', allLightCount: 5, user: { username: 'u2' } },
            { content: '<p>亮评1</p>', allLightCount: 30, user: { username: 'u1' } },
            { content: '<p>隐藏</p>', isHidden: true, allLightCount: 99 },
          ],
        },
      },
    },
  })}</script>`;
  const parsed = parseThreadPage(html);
  const item = mapThread({ tid: 123, title: '哈基米大王', time: '1小时前' }, parsed, '虎扑·步行街主干道', now, 2);
  assert.equal(item.sourceId, '123');
  assert.equal(item.url, 'https://bbs.hupu.com/123.html');
  assert.equal(item.author, 'JR1');
  assert.equal(item.text, '正文内容');
  assert.deepEqual(item.media, [{ kind: 'image', url: 'https://i5.hoopchina.com.cn/cat.jpg' }]);
  assert.deepEqual(item.comments, [
    { author: 'u1', text: '亮评1', likes: 30 },
    { author: 'u2', text: '亮评2', likes: 5 },
  ]);

  const fetchedUrls = [];
  const items = await collectHupu(
    /** @type {any} */ ({
      config: { topics: [{ id: 34, name: '步行街主干道' }], pages: 1, maxPerRun: 5, hotComments: 2 },
      limit: 5,
      isSeen: (id) => id === '111',
      log() {},
      fetch: async (url) => {
        fetchedUrls.push(url);
        if (url.includes('topicThreads')) {
          return new Response(
            JSON.stringify({
              data: {
                topicThreads: [
                  { tid: 111, title: '已见跳过', time: '1小时前' },
                  { tid: 123, title: '哈基米大王', time: '1小时前', replies: 45, recommendNum: 12 },
                ],
              },
            }),
          );
        }
        return new Response(html);
      },
    }),
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].sourceId, '123');
  assert.equal(fetchedUrls.filter((u) => u.endsWith('.html')).length, 1);
});

test('豆瓣小组话题映射与 collect 跨组去重', async () => {
  assert.equal(parseDoubanTime('2026-11-27 14:08:28'), Date.parse('2026-11-27T14:08:28+08:00'));
  assert.equal(mapTopic({ id: 1, is_ad: true, title: '广告' }, '豆瓣·测试'), null);

  const item = mapTopic(
    {
      id: 506954302,
      title: '笑死我了',
      abstract: '补充说明',
      create_time: '2026-11-27 14:08:28',
      reactions_count: 15,
      comments_count: 8,
      reshares_count: 2,
      author: { name: '豆友' },
      photos: [{ image: { large: { url: 'https://img3.doubanio.com/a.jpg' } } }],
    },
    '豆瓣·豆瓣π组',
  );
  assert.equal(item.sourceId, '506954302');
  assert.equal(item.url, 'https://www.douban.com/group/topic/506954302/');
  assert.deepEqual(item.media, [{ kind: 'image', url: 'https://img3.doubanio.com/a.jpg', headers: { Referer: 'https://m.douban.com/' } }]);
  assert.deepEqual(item.metrics, { likes: 15, comments: 8, shares: 2 });

  const items = await collectDouban(
    /** @type {any} */ ({
      config: { groups: [{ id: 'g1', name: '组1' }, { id: 'g2', name: '组2' }], maxPerGroup: 10 },
      log() {},
      fetch: async (url) => {
        if (url.includes('/g2/')) return new Response('err', { status: 500 });
        return new Response(
          JSON.stringify({
            topics: [
              { id: 10, title: '正常贴', create_time: '2026-11-27 10:00:00', photos: [] },
              { id: 10, title: '重复贴', create_time: '2026-11-27 10:00:00', photos: [] },
              { id: 11, is_ad: true, title: '推广' },
            ],
          }),
        );
      },
    }),
  );
  assert.deepEqual(items.map((i) => i.sourceId), ['10']);
});

test('Lemmy 图片判断、过滤规则与 collect', async () => {
  assert.equal(isImageUrl('https://lemmy.world/pictrs/image/a.png', ''), true);
  assert.equal(isImageUrl('https://example.com/file', 'image/webp'), true);
  assert.equal(isImageUrl('https://example.com/article', 'text/html'), false);

  assert.equal(mapPost({ post: { id: 1, featured_community: true, name: '置顶' } }, 'Lemmy·Memes'), null);
  assert.equal(mapPost({ post: { id: 2, nsfw: true, name: 'NSFW' } }, 'Lemmy·Memes'), null);
  assert.equal(mapPost({ post: { id: 3, url: 'https://news.example/a', name: '纯外链' } }, 'Lemmy·Memes'), null);

  const items = await collectLemmy(
    /** @type {any} */ ({
      config: { communities: [{ name: 'memes', label: 'Memes' }], maxPerCommunity: 5 },
      log() {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            posts: [
              {
                post: {
                  id: 5489,
                  name: 'Funny Cat',
                  url: 'https://lemmy.world/pictrs/image/cat.png',
                  url_content_type: 'image/png',
                  published: '2026-11-27T01:00:00Z',
                  ap_id: 'https://lemmy.world/post/5489',
                },
                creator: { name: 'alice' },
                counts: { upvotes: 100, comments: 12 },
              },
            ],
          }),
        ),
    }),
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].channel, 'Lemmy·Memes');
  assert.deepEqual(items[0].media, [{ kind: 'image', url: 'https://lemmy.world/pictrs/image/cat.png' }]);
  assert.deepEqual(items[0].metrics, { likes: 100, comments: 12 });
});

test('hotlist V2EX 过滤 promotions 并强制走代理', async () => {
  const list = hotlist.parseV2ex([
    { id: 1, title: '赞助推广', node: { name: 'promotions' } },
    { id: 2, title: '上班摸鱼被抓怎么办', url: 'https://www.v2ex.com/t/2', node: { name: 'career' } },
  ]);
  assert.deepEqual(list, [{ title: '上班摸鱼被抓怎么办', url: 'https://www.v2ex.com/t/2', rank: 1 }]);

  const calls = [];
  const items = await hotlist.collect(
    /** @type {any} */ ({
      config: { providers: ['v2ex'] },
      log() {},
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify([{ id: 2, title: '测试热帖', node: { name: 'share' } }]));
      },
    }),
  );
  assert.equal(calls[0].init.proxy, true);
  assert.equal(items[0].channel, 'V2EX热门');
});

test('B站 popular 综合热门采集', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const items = await collectBilibili(
    /** @type {any} */ ({
      config: { rankings: [], popular: true, maxPerRanking: 5, hotComments: 0 },
      log() {},
      fetch: async (url) => {
        assert.match(url, /\/popular\?/);
        return new Response(
          JSON.stringify({
            code: 0,
            data: { list: [{ bvid: 'BVpop1', aid: 1, title: '热门视频', pubdate: nowSec, stat: { view: 1000, like: 50 } }] },
          }),
        );
      },
    }),
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].channel, 'B站·综合热门');
  assert.equal(items[0].sourceId, 'BVpop1');
});

test('Telegram 按 ctx.limit 计算预算并限制每频道抓取量', async () => {
  const counts = new Map();
  const pageHtml = (u) => {
    const msgs = Array.from({ length: 10 }, (_, i) => {
      const id = 100 + i;
      return `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="${u}/${id}"><div class="tgme_widget_message_text js-message_text">这是一条足够长的测试沙雕消息内容编号${id}</div><div class="tgme_widget_message_footer"><span class="tgme_widget_message_views">10</span><a class="tgme_widget_message_date" href="https://t.me/${u}/${id}"><time datetime="2026-11-27T10:00:00+00:00"></time></a></div></div></div>`;
    }).join('');
    return `<html><body>${msgs}</body></html>`;
  };
  const items = await collectTelegram(
    /** @type {any} */ ({
      config: {
        channels: [
          { username: 'ch1', name: '频道1' },
          { username: 'ch2', name: '频道2' },
          { username: 'ch3', name: '频道3' },
        ],
        maxPostsPerRun: 40,
      },
      limit: 5,
      secretsDir: 'Z:\\nonexistent-secrets-dir',
      log() {},
      fetch: async (url) => {
        const u = url.match(/t\.me\/s\/([^/?]+)/)[1];
        counts.set(u, (counts.get(u) || 0) + 1);
        return new Response(pageHtml(u));
      },
    }),
  );
  assert.equal(items.length, 5);
});
