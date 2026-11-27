import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildRawItem,
  classifyMedia,
  cleanTelegramText,
  groupMessages,
  largestPhotoSize,
  mapReactions,
  openMtproto,
  parseSocksProxy,
  pickTopComments,
} from '../src/collector/sources/telegram-mtproto.js';
import { NeedsLoginError } from '../src/collector/errors.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/sources-login-telegram-messages.json', import.meta.url), 'utf8'));
const MAX = 20 * 1024 * 1024;

test('cleanTelegramText 去掉 via / from…via / 投稿日期', () => {
  assert.deepEqual(cleanTelegramText('这视频看一次笑一次\n\nfrom 叮当猫猫－有趣的事 via 鸭累鸭累'), {
    text: '这视频看一次笑一次\n\nfrom 叮当猫猫－有趣的事',
    via: '鸭累鸭累',
  });
  assert.deepEqual(cleanTelegramText('投稿日期：2026-11-27\n正文\nvia Blausäure'), { text: '正文', via: 'Blausäure' });
  assert.deepEqual(cleanTelegramText('via 某人\n开头署名'), { text: '开头署名', via: '某人' });
  assert.deepEqual(cleanTelegramText('via 鸭累鸭累'), { text: '', via: '鸭累鸭累' });
  assert.deepEqual(cleanTelegramText('普通文字 via 不是行首也不算？'), { text: '普通文字 via 不是行首也不算？' });
  assert.deepEqual(cleanTelegramText(''), { text: '' });
});

test('mapReactions：自定义 / 付费表情合并成 ⭐，按数量排序', () => {
  assert.deepEqual(mapReactions(fx.messages[1].reactions), [
    { emoji: '🤣', count: 230 },
    { emoji: '👍', count: 41 },
    { emoji: '⭐', count: 10 },
  ]);
  assert.deepEqual(mapReactions(undefined), []);
});

test('classifyMedia：照片 / 视频 / 动图 / 超限视频 / 贴纸', () => {
  const [, video, albumB, albumA, gif, big, sticker] = fx.messages;
  assert.deepEqual(classifyMedia(video.media, MAX), { kind: 'video', download: 'full', w: 720, h: 1280, duration: 23, size: 8123456, spoiler: true });
  assert.deepEqual(classifyMedia(albumB.media, MAX), { kind: 'image', download: 'full', w: 1280, h: 960, spoiler: false });
  assert.deepEqual(classifyMedia(albumA.media, MAX), { kind: 'image', download: 'full', w: 800, h: 600, spoiler: false });
  assert.equal(classifyMedia(gif.media, MAX).kind, 'animation');
  assert.equal(classifyMedia(big.media, MAX).download, 'poster');
  assert.equal(classifyMedia(sticker.media, MAX), null);
  assert.equal(largestPhotoSize(video.media.document.thumbs).type, 'm');
});

test('groupMessages：相册合并、服务消息 / 空消息 / 贴纸跳过', () => {
  const groups = groupMessages(fx.messages, MAX);
  assert.deepEqual(
    groups.map((g) => g.map((m) => m.id)),
    [[211029], [211027, 211028], [211026], [211025]],
  );
});

test('buildRawItem：相册取最小 id，via 优先于签名，反应 / 敏感 / 指标', () => {
  const groups = groupMessages(fx.messages, MAX);
  const album = buildRawItem('woshadiao', '每日沙雕墙', groups[1], [{ kind: 'image', buffer: Buffer.from('a') }], [], MAX);
  assert.deepEqual(album, {
    sourceId: 'woshadiao/211027',
    channel: '每日沙雕墙',
    url: 'https://t.me/woshadiao/211027',
    media: [{ kind: 'image', buffer: Buffer.from('a') }],
    metrics: { views: 9050, comments: 0 },
    publishedAt: 1795749000000,
    author: 'Blausäure',
    text: '还以为有人在通缉我\n\nGTA VI 把我的脑子操坏了',
    reactions: [{ emoji: '😁', count: 88 }],
  });

  const comments = [{ author: '王五', text: '最高赞', likes: 20 }];
  const video = buildRawItem('woshadiao', '每日沙雕墙', groups[0], [], comments, MAX);
  assert.equal(video.author, '鸭累鸭累');
  assert.equal(video.sensitive, true);
  assert.equal(video.metrics.comments, 12);
  assert.equal(video.reactions[0].emoji, '🤣');
  assert.deepEqual(video.comments, comments);

  const noVia = buildRawItem('c', 'C', [{ ...fx.messages[1], message: '纯文字', media: undefined }], [], [], MAX);
  assert.equal(noVia.author, '投稿机器人 Neo');
  assert.equal(noVia.sensitive, undefined);
});

test('pickTopComments：按反应总数再按长度，只要有字的，最多 3 条', () => {
  assert.deepEqual(pickTopComments(fx.replies), [
    { author: '王五', text: '最高赞', likes: 20 },
    { author: 'lisi', text: '笑死，这是我今天看到最好笑的', likes: 5 },
    { author: '张 三', text: '哈哈哈哈', likes: 5 },
  ]);
});

test('parseSocksProxy', () => {
  assert.deepEqual(parseSocksProxy('socks5://127.0.0.1:7890'), { ip: '127.0.0.1', port: 7890, socksType: 5, timeout: 15 });
  assert.deepEqual(parseSocksProxy('socks5://u%40x:p@h:1'), { ip: 'h', port: 1, socksType: 5, timeout: 15, username: 'u@x', password: 'p' });
  assert.equal(parseSocksProxy(undefined), undefined);
  assert.throws(() => parseSocksProxy('http://127.0.0.1:7890'));
});

test('openMtproto：没有会话文件 → NeedsLoginError', async () => {
  const ctx = {
    config: { apiId: 1, apiHash: 'x'.repeat(32) },
    rootConfig: {},
    secretsDir: mkdtempSync(join(tmpdir(), 'fc-tg-')),
    log() {},
    state: new Map(),
    fetch: globalThis.fetch,
  };
  await assert.rejects(openMtproto(ctx), (err) => err instanceof NeedsLoginError && err.source === 'telegram');
  await assert.rejects(openMtproto({ ...ctx, config: {} }), NeedsLoginError);
});
