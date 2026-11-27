import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NeedsLoginError } from '../src/collector/errors.js';
import { collect as collectBilibili, mapComments, mapVideo } from '../src/collector/sources/bilibili.js';
import * as hotlist from '../src/collector/sources/hotlist.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

test('B站排行映射', () => {
  const ranking = fixture('collector-bilibili-ranking.json');
  const comments = mapComments(fixture('collector-bilibili-replies.json'), 2);
  assert.deepEqual(comments, [
    { author: '初阳樱雪', text: '里面最难的就是白乳胶 基本什么都要用到[Mygo表情包_Love]', likes: 47022 },
    { author: '氹孑氼亣巛', text: '“不用做到完美”“慢慢来也没关系”“不需要画的太精细”“不是只有画家才会画画”“试试看，你也能做到的！”', likes: 12647 },
  ]);
  const v = ranking.data.list[0];
  const item = mapVideo(v, 1, 'B站·鬼畜排行', comments);
  assert.equal(item.sourceId, 'BV1euy6zeEDx');
  assert.equal(item.url, 'https://www.bilibili.com/video/BV1euy6zeEDx');
  assert.equal(item.embed, 'https://player.bilibili.com/player.html?bvid=BV1euy6zeEDx&autoplay=0');
  assert.equal(item.title, '“MJ宇宙之最正能量的一集”');
  assert.equal(item.text, '烂活');
  assert.equal(item.author, '冬夏玛德發');
  assert.equal(item.channel, 'B站·鬼畜排行');
  assert.equal(item.publishedAt, v.pubdate * 1000);
  assert.deepEqual(item.metrics, {
    views: v.stat.view, likes: v.stat.like, coins: v.stat.coin, comments: v.stat.reply, shares: v.stat.share, rank: 1,
  });
  assert.equal(item.media.length, 1);
  assert.equal(item.media[0].kind, 'image');
  assert.match(item.media[0].url, /^https:\/\/i\d\.hdslb\.com\//);
  assert.deepEqual(item.media[0].headers, { Referer: 'https://www.bilibili.com/' });
  assert.equal(item.comments, comments);

  const long = mapVideo(ranking.data.list[1], 2, 'B站·鬼畜排行');
  assert.ok([...long.text].length <= 200);
  assert.ok(!long.text.includes('\r'));
  assert.equal(long.comments, undefined);
});

test('知乎热榜解析（大整数 id 从 url 取）', () => {
  const list = hotlist.parseZhihu(fixture('collector-hotlist-zhihu.json'));
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], {
    title: '巴基斯坦航天员随神舟二十四号进驻天宫，是否预示着美国、日本或者其他国家航天员今后可能也可以？',
    url: 'https://www.zhihu.com/question/2108915782302421410',
    rank: 1,
  });
});

test('B站 collect：已见稿件不拉热评，412 后熔断，旧稿跳过', async () => {
  const ranking = fixture('collector-bilibili-ranking.json');
  const fresh = Math.floor(Date.now() / 1000) - 3600;
  ranking.data.list = [
    { ...ranking.data.list[0], pubdate: fresh },
    { ...ranking.data.list[1], pubdate: fresh, bvid: 'BVseen', aid: 2 },
    { ...ranking.data.list[1], pubdate: fresh, bvid: 'BVnew', aid: 3 },
    { ...ranking.data.list[1], pubdate: fresh - 40 * 86400, bvid: 'BVold', aid: 4 },
  ];
  const urls = [];
  const ctx = {
    config: { rankings: [{ rid: 1007, name: '鬼畜' }], maxPerRanking: 30, hotComments: 3 },
    isSeen: (id) => id === 'BVseen',
    log() {},
    fetch: async (url) => {
      urls.push(url);
      if (url.includes('ranking/v2')) return new Response(JSON.stringify(ranking));
      return new Response('<html>', { status: 412 });
    },
  };
  const items = await collectBilibili(/** @type {any} */ (ctx));
  assert.deepEqual(items.map((i) => i.sourceId), ['BV1euy6zeEDx', 'BVseen', 'BVnew']);
  assert.equal(items[0].channel, 'B站·鬼畜排行');
  // 第一条 412 → 熔断，后面不再请求评论
  assert.equal(urls.filter((u) => u.includes('reply/main')).length, 1);
});

test('百度热搜解析（跳过置顶）', () => {
  const list = hotlist.parseBaidu(fixture('collector-hotlist-baidu.json'));
  assert.deepEqual(list.map((e) => [e.title, e.rank]), [
    ['今起电视开机广告没了', 1], ['央视主持人罕见不解质疑郭士强换人', 2], ['新一代通信网承载“万物智联”', 3],
  ]);
  assert.match(list[0].url, /^https:\/\/m\.baidu\.com\/s\?word=/);
});

test('微博热搜解析（跳过广告）', () => {
  const list = hotlist.parseWeibo(fixture('collector-hotlist-weibo.json'));
  assert.deepEqual(list.map((e) => e.title), ['猫咪偷吃被抓现行后装睡', '男子把外卖备注写成小作文']);
  assert.equal(list[1].rank, 2);
  assert.equal(list[0].url, `https://s.weibo.com/weibo?q=${encodeURIComponent('#猫咪偷吃被抓现行后装睡#')}`);
});

test('热榜条目：textOnly、sourceId = provider:sha1 前 12 位', () => {
  const [item] = hotlist.toItems('baidu', [{ title: '今起电视开机广告没了', url: 'https://x.example/', rank: 1 }], 123);
  assert.equal(item.channel, '百度热搜');
  assert.match(item.sourceId, /^baidu:[0-9a-f]{12}$/);
  assert.equal(item.sourceId, hotlist.hotlistSourceId('baidu', '今起电视开机广告没了'));
  assert.equal(item.textOnly, true);
  assert.equal(item.publishedAt, 123);
  assert.deepEqual(item.metrics, { rank: 1 });
  assert.deepEqual(item.media, []);
});

test('热榜 collect：没 Cookie 跳过微博；全部需要登录才抛 NeedsLoginError', async () => {
  const logs = [];
  const zhihu = JSON.stringify(fixture('collector-hotlist-zhihu.json'));
  const ctx = {
    config: { providers: ['zhihu', 'weibo'], weiboCookie: '' },
    fetch: async () => new Response(zhihu, { status: 200 }),
    log: (m) => logs.push(m),
  };
  const items = await hotlist.collect(/** @type {any} */ (ctx));
  assert.equal(items.length, 3);
  assert.ok(logs.some((m) => m.includes('weiboCookie')));
  ctx.config = { providers: ['weibo'], weiboCookie: '' };
  await assert.rejects(hotlist.collect(/** @type {any} */ (ctx)), NeedsLoginError);
});

test('B站 / 抖音 / 头条热榜解析', () => {
  const bili = hotlist.parseBilibili({
    list: [
      { keyword: '广告词条', show_name: '广告词条', pos: 1, stat_datas: { is_commercial: '1' } },
      { keyword: '黎曼猜想', show_name: '黎曼猜想的证明压缩到了322页', pos: 2, stat_datas: { is_commercial: '0' } },
    ],
  });
  assert.deepEqual(bili, [
    { title: '黎曼猜想的证明压缩到了322页', url: 'https://search.bilibili.com/all?keyword=%E9%BB%8E%E6%9B%BC%E7%8C%9C%E6%83%B3', rank: 2 },
  ]);

  const douyin = hotlist.parseDouyin({
    word_list: [{ word: '抽象猫猫上线' }, { word: '' }],
  });
  assert.deepEqual(douyin, [
    { title: '抽象猫猫上线', url: 'https://www.douyin.com/search/%E6%8A%BD%E8%B1%A1%E7%8C%AB%E7%8C%AB%E4%B8%8A%E7%BA%BF', rank: 1 },
  ]);

  const toutiao = hotlist.parseToutiao({
    data: [
      { Title: '离谱大事件', ClusterId: 7712319974953681000, ClusterIdStr: '7712319974953680950' },
      { Title: '兜底链接', Url: 'https://www.toutiao.com/trending/123/' },
    ],
  });
  assert.deepEqual(toutiao, [
    { title: '离谱大事件', url: 'https://www.toutiao.com/trending/7712319974953680950/', rank: 1 },
    { title: '兜底链接', url: 'https://www.toutiao.com/trending/123/', rank: 2 },
  ]);
});
