import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NeedsLoginError } from '../src/collector/errors.js';
import { cleanContent, collect, imageHeaders, mapEntry, mapTucao } from '../src/collector/sources/jandan.js';

test('煎蛋正文清理与图片 Referer 判定', () => {
  assert.equal(cleanContent('哈哈<br>笑死<p>第二行</p>#img#\n#img#'), '哈哈\n笑死\n第二行');
  assert.equal(cleanContent('#img#\n#img#'), '');

  assert.deepEqual(imageHeaders('https://wx4.sinaimg.cn/large/abc.jpg'), { Referer: 'https://weibo.com/' });
  assert.deepEqual(imageHeaders('https://tvax3.sinaimg.cn/large/abc.jpg'), { Referer: 'https://weibo.com/' });
  assert.deepEqual(imageHeaders('https://img.wangmoyu.com/large/abc.jpg'), { Referer: 'https://jandan.net/' });
});

test('煎蛋吐槽映射：hot 优先、按赞降序并去重', () => {
  const comments = mapTucao(
    {
      code: 0,
      data: {
        hot: [{ id: 10, author: '热评哥', content: '神吐槽 #img#', vote_positive: 12 }],
        list: [
          { id: 10, author: '热评哥', content: '神吐槽 #img#', vote_positive: 12 },
          { id: 11, author: '路人', content: '哈哈', vote_positive: 3 },
          { id: 12, author: '大赞', content: '确实<br>绝了', vote_positive: 25 },
          { id: 13, author: '纯图', content: '#img#', vote_positive: 99 },
        ],
      },
    },
    2,
  );
  assert.deepEqual(comments, [
    { author: '热评哥', text: '神吐槽', likes: 12 },
    { author: '大赞', text: '确实\n绝了', likes: 25 },
  ]);
});

test('煎蛋条目映射：兼容 date_unix=0、纯图帖与树洞纯文本', () => {
  const pic = mapEntry(
    {
      id: 6254075,
      author: '杯面骑士',
      date: '2026-11-27T14:53:45+08:00',
      date_unix: 0,
      post_title: '无聊图',
      content: '#img#\n#img#',
      vote_positive: 21,
      sub_comment_count: 7,
      images: [
        { url: 'https://wx4.sinaimg.cn/mw600/a.jpg', full_url: 'https://wx4.sinaimg.cn/large/a.jpg' },
        { url: '//img.wangmoyu.com/mw600/b.jpg' },
      ],
    },
    '煎蛋·热榜',
    [{ author: 'A', text: '笑死', likes: 2 }],
  );
  assert.equal(pic.sourceId, '6254075');
  assert.equal(pic.channel, '煎蛋·无聊图');
  assert.equal(pic.url, 'https://jandan.net/t/6254075');
  assert.equal(pic.text, undefined);
  assert.equal(pic.publishedAt, Date.parse('2026-11-27T14:53:45+08:00'));
  assert.deepEqual(pic.metrics, { likes: 21, comments: 7 });
  assert.deepEqual(pic.media, [
    { kind: 'image', url: 'https://wx4.sinaimg.cn/large/a.jpg', headers: { Referer: 'https://weibo.com/' } },
    { kind: 'image', url: 'https://img.wangmoyu.com/mw600/b.jpg', headers: { Referer: 'https://jandan.net/' } },
  ]);
  assert.equal(pic.comments.length, 1);

  const treehole = mapEntry(
    {
      id: 6254099,
      author: '康师博',
      date: 'invalid',
      date_unix: 1700000000,
      post_title: '',
      content: '早上多买了两个包子',
      vote_positive: 5,
      sub_comment_count: 0,
      images: [],
    },
    '煎蛋·树洞',
  );
  assert.equal(treehole.channel, '煎蛋·树洞');
  assert.equal(treehole.text, '早上多买了两个包子');
  assert.equal(treehole.publishedAt, 1700000000 * 1000);
  assert.equal(mapEntry({ id: 1, content: '#img#', images: [] }, '煎蛋·无聊图'), null);
});

test('煎蛋 collect：跨板块去重、过滤高踩、已见不拉吐槽、单板块失败容错', async () => {
  const tucaoUrls = [];
  const ctx = {
    config: { boards: ['top4hr', 'pic', 'treehole'], maxPerBoard: 30, hotComments: 2 },
    isSeen: (id) => id === '200',
    log() {},
    fetch: async (url) => {
      if (url.includes('/top/4hr')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 100, post_title: '无聊图', date: '2026-11-27T14:00:00+08:00', content: 'top帖', vote_positive: 50, vote_negative: 2, sub_comment_count: 3, images: [] },
              { id: 200, post_title: '无聊图', date: '2026-11-27T14:00:00+08:00', content: '已见帖', vote_positive: 30, vote_negative: 0, sub_comment_count: 5, images: [] },
            ],
          }),
        );
      }
      if (url.includes('/comment/list/26402')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 100, post_title: '无聊图', date: '2026-11-27T14:00:00+08:00', content: '重复', vote_positive: 50, vote_negative: 2, sub_comment_count: 3, images: [] },
              { id: 300, post_title: '无聊图', date: '2026-11-27T14:05:00+08:00', content: '高踩过滤', vote_positive: 2, vote_negative: 15, sub_comment_count: 0, images: [] },
              { id: 400, post_title: '无聊图', date: '2026-11-27T14:10:00+08:00', content: '新帖', vote_positive: 8, vote_negative: 1, sub_comment_count: 0, images: [] },
            ],
          }),
        );
      }
      if (url.includes('/comment/list/102312')) {
        return new Response('err', { status: 502 });
      }
      if (url.includes('/tucao/list/')) {
        tucaoUrls.push(url);
        return new Response(JSON.stringify({ code: 0, data: { hot: [{ id: 1, author: 'x', content: '好笑', vote_positive: 9 }], list: [] } }));
      }
      throw new Error('unexpected url');
    },
  };
  const items = await collect(/** @type {any} */ (ctx));
  assert.deepEqual(items.map((i) => i.sourceId), ['100', '200', '400']);
  assert.equal(tucaoUrls.length, 1);
  assert.match(tucaoUrls[0], /\/100$/);
  assert.equal(items[0].comments[0].text, '好笑');

  await assert.rejects(
    collect(/** @type {any} */ ({ config: { boards: ['pic'] }, log() {}, fetch: async () => new Response('', { status: 403 }) })),
    NeedsLoginError,
  );
});
