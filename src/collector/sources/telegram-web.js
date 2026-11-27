// Telegram 公开频道网页预览 t.me/s/<username> 解析（无需登录）。按消息块做正则 / 字符串切片。
import { NeedsLoginError } from '../errors.js';
import { cleanTelegramText } from './telegram-mtproto.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** @param {string} s */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** "2.6K" → 2600，"1.2M" → 1200000 @param {string|undefined} s */
export function parseCount(s) {
  const m = String(s ?? '').trim().match(/^([\d.,]+)\s*([KkMm]?)$/);
  if (!m) return undefined;
  const n = Number(m[1].replace(/,/g, ''));
  const mul = { k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1;
  return Math.round(n * mul);
}

/** 消息正文 HTML → 纯文本（去隐藏链接、软连字符，保留换行） @param {string} html */
export function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      // 只含软连字符 / 空白的隐藏链接（投稿机器人的追踪链接）
      .replace(/<a\b[^>]*>((?:\s|\u00ad|&shy;|<[^>]+>)*)<\/a>/gi, '')
      .replace(/<\/(?:p|div|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\u00ad/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const bgUrl = (s) => s.match(/background-image:url\('([^']+)'\)/)?.[1];

/** 媒体块（照片 / 视频），按出现顺序 @param {string} block */
function parseMedia(block) {
  /** @type {{pos: number, media: import('../source-api.js').RawMedia, blured: boolean}[]} */
  const found = [];
  for (const m of block.matchAll(/<a class="tgme_widget_message_photo_wrap([^"]*)"[^>]*>/g)) {
    const url = bgUrl(m[0]);
    if (url) found.push({ pos: m.index, media: { kind: 'image', url }, blured: /\bblured\b/.test(m[1]) });
  }
  for (const m of block.matchAll(/<a class="tgme_widget_message_video_player([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const inner = m[2];
    const video = inner.match(/<video src="([^"]+)" class="tgme_widget_message_video js-message_video"([^>]*)>/);
    const posterUrl = bgUrl(inner.match(/<i class="tgme_widget_message_video_thumb"[^>]*>/)?.[0] ?? '');
    const dur = inner.match(/message_video_duration[^>]*>([\d:]+)</)?.[1];
    const loop = video ? /\bloop\b/.test(video[2]) : false;
    /** @type {import('../source-api.js').RawMedia} */
    const media = { kind: loop || (!dur && video) ? 'animation' : 'video' };
    if (video) media.url = decodeEntities(video[1]);
    if (posterUrl) media.posterUrl = posterUrl;
    if (dur) media.duration = dur.split(':').reduce((a, p) => a * 60 + Number(p), 0);
    const wrap = inner.match(/tgme_widget_message_video_wrap" style="width:(\d+)px;padding-top:([\d.]+)%/);
    if (wrap) {
      media.w = Number(wrap[1]);
      media.h = Math.round((media.w * Number(wrap[2])) / 100);
    }
    if (media.url || media.posterUrl) found.push({ pos: m.index, media, blured: /\bblured\b/.test(m[1]) });
  }
  return found.sort((a, b) => a.pos - b.pos);
}

/**
 * 解析一页 t.me/s HTML。相册在网页里本来就是一条消息（data-post 为组内最小 id）。
 * @param {string} html @param {string} username @param {string} name
 * @returns {{items: import('../source-api.js').RawItem[], minId: number|null, messages: number}}
 */
export function parseChannelPage(html, username, name) {
  const items = [];
  let minId = null;
  let messages = 0;
  const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
  for (const raw of blocks) {
    const post = raw.match(/data-post="[^"/]+\/(\d+)"/);
    if (!post) continue;
    messages++;
    const msgId = Number(post[1]);
    if (minId === null || msgId < minId) minId = msgId;
    // 去掉被回复消息的引用块，免得把它的缩略图 / 文字算进来
    const block = raw.replace(/<a class="tgme_widget_message_reply[\s\S]*?<\/a>/, '');

    const media = parseMedia(block);
    let text = '';
    const textStart = block.indexOf('<div class="tgme_widget_message_text js-message_text"');
    if (textStart >= 0) {
      let end = block.length;
      for (const marker of ['<div class="tgme_widget_message_reactions', '<div class="tgme_widget_message_footer']) {
        const i = block.indexOf(marker, textStart);
        if (i >= 0 && i < end) end = i;
      }
      text = htmlToText(block.slice(textStart, end));
    }
    const cleaned = cleanTelegramText(text);
    const sigHtml = block.match(/<span class="tgme_widget_message_from_author"[^>]*>([\s\S]*?)<\/span>/)?.[1];
    const signature = sigHtml ? htmlToText(sigHtml) : '';
    const author = cleaned.via || signature || undefined;

    // 没媒体、去掉标签和表情后不足 10 字的纯文字（如「#NSFW 提前预警」）不算内容
    const meaningful = cleaned.text.replace(/#\S+/g, '').replace(/[^\p{L}\p{N}]/gu, '');
    if (!media.length && [...meaningful].length < 10) continue;

    const reactions = [];
    for (const r of block.matchAll(/<span class="tgme_reaction[^"]*">([\s\S]*?)<\/span>/g)) {
      const emoji = r[1].match(/<b>([^<]+)<\/b>/)?.[1] ?? '⭐';
      const count = parseCount(r[1].replace(/<[^>]+>/g, '').replace(emoji, ''));
      if (count) reactions.push({ emoji, count });
    }
    const views = parseCount(block.match(/<span class="tgme_widget_message_views">([^<]+)</)?.[1]);
    const datetime = block.match(/<time datetime="([^"]+)"/)?.[1];
    const publishedAt = datetime ? Date.parse(datetime) : Date.now();

    /** @type {import('../source-api.js').RawItem} */
    const item = {
      sourceId: `${username}/${msgId}`,
      channel: name,
      url: `https://t.me/${username}/${msgId}`,
      media: media.map((m) => m.media),
      metrics: views !== undefined ? { views } : {},
      publishedAt,
    };
    if (author) item.author = author;
    if (cleaned.text) item.text = cleaned.text;
    if (reactions.length) item.reactions = reactions;
    if (media.some((m) => m.blured)) item.sensitive = true;
    items.push(item);
  }
  return { items, minId, messages };
}

/**
 * 抓频道最近 maxPosts 条（按 ?before= 往前翻页）。
 * @param {import('../source-api.js').SourceContext} ctx
 * @param {string} username @param {string} name @param {number} maxPosts
 */
export async function fetchChannelWeb(ctx, username, name, maxPosts) {
  const byId = new Map();
  let before = null;
  const maxPages = Math.ceil(maxPosts / 10) + 3;
  for (let page = 0; page < maxPages && byId.size < maxPosts; page++) {
    const url = `https://t.me/s/${username}${before ? `?before=${before}` : ''}`;
    const res = await ctx.fetch(url, { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      if (page === 0) throw needsLogin(username, `t.me/s 返回 ${res.status}`);
      break;
    }
    if (!res.ok) throw new Error(`t.me/s/${username} HTTP ${res.status}`);
    const { items, minId, messages } = parseChannelPage(await res.text(), username, name);
    if (!messages) {
      if (page === 0) throw needsLogin(username, '网页预览没有任何消息');
      break;
    }
    for (const it of items) byId.set(it.sourceId, it);
    if (!minId || (before && minId >= before)) break;
    before = minId;
  }
  const id = (it) => Number(it.sourceId.split('/')[1]);
  return [...byId.values()].sort((a, b) => id(b) - id(a)).slice(0, maxPosts);
}

/** @param {string} username @param {string} why */
function needsLogin(username, why) {
  return new NeedsLoginError(
    'telegram',
    `频道 @${username} 没有网页预览（${why}），需要走 MTProto：在 config/collector.json 的 sources.telegram 填 apiId / apiHash，再运行 npm run tg:login 生成 .secrets/telegram.session`,
  );
}
