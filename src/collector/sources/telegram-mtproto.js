// Telegram MTProto 采集（GramJS，需要先 `npm run tg:login` 生成 .secrets/telegram.session）。
// 由 telegram.js 分发器按需懒加载；GramJS 本身也只在 openMtproto() 里才 import，
// 所以下面的纯函数（cleanTelegramText 等）可以被 telegram-web.js / 测试低成本复用。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NeedsLoginError } from '../errors.js';

const LOGIN_HINT = '在仓库根目录运行 npm run tg:login 登录 Telegram（会生成 .secrets/telegram.session）';
const FLOOD_SLEEP_MAX_S = 60;
const COMMENT_FETCH = 30;
const TOP_COMMENTS = 3;
const DOWNLOAD_TIMEOUT_MS = 45_000;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---------- 纯函数（测试用 GramJS 风格的普通对象即可） ----------

/** BigInteger / bigint / number → number */
const num = (v) => (v == null ? 0 : Number(String(v)));

const VIA_RE = /^(?:(from\s+.+?)\s+)?via\s+(.+)$/i;

/**
 * 去掉投稿频道的尾巴：「via 投稿人」「from 来源 via 投稿人」行、「投稿日期：」行。
 * @param {string} raw
 * @returns {{text: string, via?: string}}
 */
export function cleanTelegramText(raw) {
  let lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n');
  lines = lines.filter((l) => !/^\s*投稿日期[：:]/.test(l));
  let via;
  // 投稿人行通常在末尾，偶尔在开头
  for (const idx of [lastNonEmpty(lines), firstNonEmpty(lines)]) {
    if (idx < 0) continue;
    const m = lines[idx].trim().match(VIA_RE);
    if (!m) continue;
    via = m[2].trim();
    if (m[1]) lines[idx] = m[1].trim();
    else lines.splice(idx, 1);
    break;
  }
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return via ? { text, via } : { text };
}

function lastNonEmpty(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return i;
  return -1;
}
function firstNonEmpty(lines) {
  return lines.findIndex((l) => l.trim());
}

/**
 * MessageReactions → [{emoji, count}]；自定义表情 / 付费星星统一记为 ⭐。
 * @param {any} reactions
 */
export function mapReactions(reactions) {
  const out = new Map();
  for (const r of reactions?.results ?? []) {
    const count = num(r.count);
    if (!count) continue;
    const emoji = r.reaction?.className === 'ReactionEmoji' && r.reaction.emoticon ? r.reaction.emoticon : '⭐';
    out.set(emoji, (out.get(emoji) ?? 0) + count);
  }
  return [...out].map(([emoji, count]) => ({ emoji, count })).sort((a, b) => b.count - a.count);
}

/** @param {any} reactions */
export function reactionTotal(reactions) {
  return mapReactions(reactions).reduce((s, r) => s + r.count, 0);
}

/**
 * 判断一条消息的媒体怎么处理。
 * @param {any} media           message.media
 * @param {number} maxVideoBytes
 * @returns {null | {kind: 'image'|'video'|'animation', download: 'full'|'poster', w?: number, h?: number, duration?: number, size?: number, spoiler: boolean}}
 */
export function classifyMedia(media, maxVideoBytes) {
  if (!media) return null;
  const spoiler = Boolean(media.spoiler);
  if (media.className === 'MessageMediaPhoto') {
    if (!media.photo || media.photo.className === 'PhotoEmpty') return null;
    const best = largestPhotoSize(media.photo.sizes);
    return { kind: 'image', download: 'full', w: best?.w, h: best?.h, spoiler };
  }
  if (media.className !== 'MessageMediaDocument') return null;
  const doc = media.document;
  if (!doc || doc.className === 'DocumentEmpty') return null;
  const attrs = doc.attributes ?? [];
  const has = (cn) => attrs.find((a) => a.className === cn);
  if (has('DocumentAttributeSticker') || has('DocumentAttributeAudio')) return null;
  const size = num(doc.size);
  const video = has('DocumentAttributeVideo');
  if (video || String(doc.mimeType).startsWith('video/')) {
    if (video?.roundMessage) return null;
    const kind = has('DocumentAttributeAnimated') ? 'animation' : 'video';
    return {
      kind,
      download: size && size <= maxVideoBytes ? 'full' : 'poster',
      w: video?.w,
      h: video?.h,
      duration: video?.duration != null ? Math.round(Number(video.duration)) : undefined,
      size,
      spoiler,
    };
  }
  if (/^image\/(jpeg|png|webp|gif)$/.test(String(doc.mimeType)) && size <= maxVideoBytes) {
    const img = has('DocumentAttributeImageSize');
    return { kind: 'image', download: 'full', w: img?.w, h: img?.h, size, spoiler };
  }
  return null;
}

/** 照片里字节数最大的尺寸（PhotoSize / PhotoSizeProgressive）。 */
export function largestPhotoSize(sizes) {
  let best;
  let bestBytes = -1;
  for (const s of sizes ?? []) {
    const bytes = s.className === 'PhotoSizeProgressive' ? Math.max(...(s.sizes ?? [0])) : s.className === 'PhotoSize' ? num(s.size) : -1;
    if (bytes > bestBytes) {
      best = s;
      bestBytes = bytes;
    }
  }
  return best;
}

/** 消息是否值得收录：服务消息 / 空消息 / 无文字且无可用媒体的跳过。 */
export function isContentMessage(msg, maxVideoBytes) {
  if (!msg || msg.className !== 'Message') return false;
  return Boolean(String(msg.message ?? '').trim()) || Boolean(classifyMedia(msg.media, maxVideoBytes));
}

/**
 * 按 groupedId 把相册合成一组；保持新→旧顺序，组内按 id 升序。
 * @param {any[]} messages   getMessages 结果（新→旧）
 * @returns {any[][]}
 */
export function groupMessages(messages, maxVideoBytes) {
  const groups = [];
  const byGroup = new Map();
  for (const msg of messages) {
    if (!isContentMessage(msg, maxVideoBytes)) continue;
    const gid = msg.groupedId != null ? String(msg.groupedId) : null;
    if (gid && byGroup.has(gid)) {
      byGroup.get(gid).push(msg);
      continue;
    }
    const group = [msg];
    if (gid) byGroup.set(gid, group);
    groups.push(group);
  }
  for (const g of groups) g.sort((a, b) => a.id - b.id);
  return groups;
}

/** 评论 / 频道签名的显示名。 */
export function senderName(sender) {
  if (!sender) return undefined;
  if (sender.title) return sender.title;
  const full = [sender.firstName, sender.lastName].filter(Boolean).join(' ').trim();
  return full || sender.username || undefined;
}

/**
 * 讨论组回复 → 热评前 n 条：按反应总数，再按长度；只要有文字的。
 * @param {any[]} replies
 */
export function pickTopComments(replies, n = TOP_COMMENTS) {
  return replies
    .filter((m) => m?.className === 'Message' && String(m.message ?? '').trim())
    .map((m) => ({ author: senderName(m.sender), text: String(m.message).trim(), likes: reactionTotal(m.reactions) }))
    .sort((a, b) => b.likes - a.likes || b.text.length - a.text.length)
    .slice(0, n)
    .map((c) => (c.author ? c : { text: c.text, likes: c.likes }));
}

/**
 * 一组消息（单条或相册）→ RawItem（媒体由调用方下载好后传入）。
 * @param {string} username
 * @param {string} name
 * @param {any[]} group
 * @param {import('../source-api.js').RawMedia[]} media
 * @param {{author?: string, text: string, likes?: number}[]} [comments]
 * @param {number} maxVideoBytes
 * @returns {import('../source-api.js').RawItem}
 */
export function buildRawItem(username, name, group, media, comments, maxVideoBytes) {
  const head = group[0];
  const textMsg = group.find((m) => String(m.message ?? '').trim());
  const { text, via } = cleanTelegramText(textMsg?.message ?? '');
  const withReplies = group.find((m) => m.replies) ?? head;
  const withReactions = group.find((m) => m.reactions?.results?.length);
  const views = Math.max(0, ...group.map((m) => num(m.views)));
  // 投稿频道的签名一般是投稿机器人，via 行才是真正的投稿人
  const author = via ?? group.map((m) => m.postAuthor).find(Boolean);
  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: `${username}/${head.id}`,
    channel: name,
    url: `https://t.me/${username}/${head.id}`,
    media,
    metrics: { views, comments: num(withReplies.replies?.replies) },
    publishedAt: num(head.date) * 1000,
  };
  if (author) item.author = author;
  if (text) item.text = text;
  const reactions = mapReactions(withReactions?.reactions);
  if (reactions.length) item.reactions = reactions;
  if (comments?.length) item.comments = comments;
  if (group.some((m) => classifyMedia(m.media, maxVideoBytes)?.spoiler)) item.sensitive = true;
  return item;
}

/**
 * `socks5://[user:pass@]host:port` → GramJS proxy 配置。
 * @param {string | undefined} url
 */
export function parseSocksProxy(url) {
  if (!url) return undefined;
  const u = new URL(url);
  if (!/^socks[45]h?:$/.test(u.protocol)) throw new Error(`proxy.socks 需要 socks5:// 地址：${url}`);
  /** @type {any} */
  const proxy = { ip: u.hostname, port: Number(u.port || 1080), socksType: u.protocol.startsWith('socks4') ? 4 : 5, timeout: 15 };
  if (u.username) proxy.username = decodeURIComponent(u.username);
  if (u.password) proxy.password = decodeURIComponent(u.password);
  return proxy;
}

// ---------- GramJS 客户端 ----------

/**
 * 建一个 GramJS 客户端（tg-login.js 也复用）。
 * device 是上报给 Telegram 的设备信息（App「设备」列表里显示的那行），默认标成 funnyCollector 方便辨认。
 * @param {{apiId: number, apiHash: string, session?: string, socks?: string, retries?: number,
 *   device?: {deviceModel?: string, systemVersion?: string, appVersion?: string}}} opts
 */
export async function createClient({ apiId, apiHash, session = '', socks, retries = 3, device = {} }) {
  const { TelegramClient } = await import('telegram');
  const { StringSession } = await import('telegram/sessions/index.js');
  const { Logger, LogLevel } = await import('telegram/extensions/Logger.js');
  const client = new TelegramClient(new StringSession(session), Number(apiId), String(apiHash), {
    connectionRetries: retries,
    proxy: parseSocksProxy(socks),
    baseLogger: new Logger(LogLevel.NONE),
    floodSleepThreshold: FLOOD_SLEEP_MAX_S, // ≤60s 的 FloodWait 由 GramJS 自动等待，更长的抛错
    deviceModel: 'funnyCollector',
    appVersion: '1.0',
    ...device,
  });
  return client;
}

function isAuthError(err) {
  return /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/.test(String(err?.errorMessage ?? err?.message ?? ''));
}

function wrapError(err, what) {
  if (isAuthError(err)) return new NeedsLoginError('telegram', `会话已失效，${LOGIN_HINT}`);
  if (err?.errorMessage === 'FLOOD' || /FLOOD_WAIT/.test(String(err?.errorMessage ?? err?.message))) {
    return new Error(`Telegram 限流（FloodWait ${err.seconds ?? '?'}s > ${FLOOD_SLEEP_MAX_S}s），${what} 本轮放弃`);
  }
  return err;
}

/**
 * @param {import('../source-api.js').SourceContext} ctx
 * @returns {Promise<{fetchChannel(username: string, name: string, maxPosts: number): Promise<import('../source-api.js').RawItem[]>, close(): Promise<void>}>}
 */
export async function openMtproto(ctx) {
  const { config, rootConfig, log } = ctx;
  if (!config.apiId || !config.apiHash) throw new NeedsLoginError('telegram', `缺少 apiId / apiHash，${LOGIN_HINT}`);
  let session;
  try {
    session = (await readFile(join(ctx.secretsDir, 'telegram.session'), 'utf8')).trim();
  } catch {
    session = '';
  }
  if (!session) throw new NeedsLoginError('telegram', LOGIN_HINT);

  const maxVideoBytes = (rootConfig?.media?.maxVideoMB ?? 20) * 1024 * 1024;
  const client = await createClient({
    apiId: config.apiId,
    apiHash: config.apiHash,
    session,
    socks: config.proxy === false ? undefined : rootConfig?.proxy?.socks,
  });
  try {
    await client.connect();
    if (!(await client.checkAuthorization())) throw new NeedsLoginError('telegram', `会话未授权，${LOGIN_HINT}`);
  } catch (err) {
    await client.destroy().catch(() => {});
    throw wrapError(err, '连接');
  }

  /** 下载一条消息的媒体 → RawMedia */
  async function downloadMedia(msg) {
    const info = classifyMedia(msg.media, maxVideoBytes);
    if (!info) return null;
    /** @type {import('../source-api.js').RawMedia} */
    const out = { kind: info.kind };
    for (const k of ['w', 'h', 'duration', 'size']) if (info[k]) out[k] = info[k];
    if (info.download === 'full') {
      const buf = await withTimeout(client.downloadMedia(msg, {}), DOWNLOAD_TIMEOUT_MS, '媒体下载超时');
      if (Buffer.isBuffer(buf) && buf.length) out.buffer = buf;
    }
    if (info.kind !== 'image') {
      // 按 type 字符串指定缩略图；传 GramJS 不认识的对象会退化成下载整个视频
      const thumbs = msg.media.document?.thumbs ?? [];
      const thumb = largestPhotoSize(thumbs) ?? thumbs.find((t) => t.className === 'PhotoCachedSize' || t.className === 'PhotoStrippedSize');
      if (thumb?.type) {
        const poster = await withTimeout(client.downloadMedia(msg, { thumb: thumb.type }), DOWNLOAD_TIMEOUT_MS, '缩略图下载超时').catch(() => undefined);
        if (Buffer.isBuffer(poster) && poster.length) out.posterBuffer = poster;
      }
    }
    return out.buffer || out.posterBuffer ? out : null;
  }

  async function fetchComments(entity, msg) {
    try {
      const replies = await client.getMessages(entity, { replyTo: msg.id, limit: COMMENT_FETCH });
      return pickTopComments([...replies]);
    } catch (err) {
      const wrapped = wrapError(err, '评论');
      if (wrapped !== err) throw wrapped;
      log(`[telegram] 评论获取失败 ${msg.id}: ${err?.errorMessage ?? err?.message}`);
      return [];
    }
  }

  return {
    async fetchChannel(username, name, maxNew, windowSize = Math.max(maxNew, 40)) {
      try {
        const entity = await client.getEntity(username);
        // 多取几条，避免相册被截断在窗口边缘
        const messages = await client.getMessages(entity, { limit: windowSize + 9 });
        const groups = groupMessages([...messages], maxVideoBytes).slice(0, windowSize);
        const items = [];
        for (const group of groups) {
          if (items.length >= maxNew) break;
          const sourceId = `${username}/${group[0].id}`;
          if (ctx.isSeen?.(sourceId)) continue;
          const media = [];
          for (const msg of group) {
            try {
              const m = await downloadMedia(msg);
              if (m) media.push(m);
            } catch (err) {
              const wrapped = wrapError(err, '媒体下载');
              if (wrapped !== err) throw wrapped;
              log(`[telegram] 媒体下载失败 ${sourceId}#${msg.id}: ${err?.message}`);
            }
          }
          const withReplies = group.find((m) => num(m.replies?.replies) >= 1);
          const comments = withReplies?.replies?.comments ? await fetchComments(entity, withReplies) : [];
          items.push(buildRawItem(username, name, group, media, comments, maxVideoBytes));
        }
        return items;
      } catch (err) {
        throw wrapError(err, `@${username}`);
      }
    },
    async close() {
      await client.destroy().catch(() => {});
    },
  };
}
