// X（Twitter）：网页版 GraphQL + 用户自己的登录 Cookie（auth_token / ct0），全部走代理。
// config.queries → SearchTimeline（Top）；config.users → UserByScreenName → UserTweets。

import { randomBytes, randomUUID } from 'node:crypto';
import { NeedsLoginError } from '../errors.js';
import {
  API_BASE,
  BEARER,
  OPERATIONS,
  QUERY_ID_CANDIDATES,
  SEARCH_FEATURES,
  USER_AGENT,
  USER_FEATURES,
  USER_TWEETS_FEATURES,
  extractQueryIds,
  findScriptUrls,
} from './x/graphql.js';

export const name = 'x';

const LOGIN_HINT = '登录 x.com 后，从浏览器 Cookie 里复制 auth_token 和 ct0 填到 sources.x，并把 enabled 改成 true';
const PAGE_SIZE = 20;
const DISCOVERY_MAX_FILES = 250;

// ---------- 纯映射 ----------

const decodeEntities = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** TweetWithVisibilityResults 等包装 → Tweet */
export function unwrapTweet(result) {
  let r = result;
  while (r && r.__typename !== 'Tweet' && r.tweet) r = r.tweet;
  return r?.rest_id && r.legacy ? r : undefined;
}

/** 时间线 instructions → 原始 Tweet 结果（去推广、去重；转推取原推）。 */
export function tweetsFromInstructions(instructions) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    let t = unwrapTweet(raw);
    const rt = unwrapTweet(t?.legacy?.retweeted_status_result?.result);
    if (rt) t = rt;
    if (!t || seen.has(t.rest_id)) return;
    seen.add(t.rest_id);
    out.push(t);
  };
  for (const ins of instructions ?? []) {
    const entries = ins.entries ?? (ins.entry ? [ins.entry] : []);
    for (const entry of entries) {
      if (/^promoted|-promoted-/i.test(entry.entryId ?? '')) continue;
      const c = entry.content ?? {};
      if (c.itemContent?.promotedMetadata) continue;
      push(c.itemContent?.tweet_results?.result);
      for (const it of c.items ?? []) {
        if (it.item?.itemContent?.promotedMetadata) continue;
        push(it.item?.itemContent?.tweet_results?.result);
      }
    }
  }
  return out;
}

function screenNameOf(tweet) {
  const u = tweet?.core?.user_results?.result;
  return u?.core?.screen_name ?? u?.legacy?.screen_name;
}

/**
 * 正文：note_tweet 优先；去掉媒体 t.co 链接，其它 t.co 展开成原链接。
 * @param {any} tweet
 */
export function tweetText(tweet) {
  const legacy = tweet.legacy ?? {};
  const note = tweet.note_tweet?.note_tweet_results?.result;
  let text = note?.text ?? legacy.full_text ?? '';
  const urls = [...(note?.entity_set?.urls ?? []), ...(legacy.entities?.urls ?? [])];
  for (const u of urls) if (u?.url && u.expanded_url) text = text.split(u.url).join(u.expanded_url);
  const mediaLinks = new Set(
    [...(legacy.extended_entities?.media ?? []), ...(legacy.entities?.media ?? [])].map((m) => m.url).filter(Boolean),
  );
  for (const link of mediaLinks) text = text.split(link).join('');
  if (!note) text = decodeEntities(text);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** extended_entities.media → RawMedia[] */
export function tweetMedia(tweet) {
  const list = tweet.legacy?.extended_entities?.media ?? tweet.legacy?.entities?.media ?? [];
  /** @type {import('../source-api.js').RawMedia[]} */
  const out = [];
  for (const m of list) {
    const w = m.original_info?.width ?? m.sizes?.large?.w;
    const h = m.original_info?.height ?? m.sizes?.large?.h;
    if (m.type === 'photo' && m.media_url_https) {
      out.push(dims({ kind: 'image', url: `${m.media_url_https}?name=large` }, w, h));
    } else if (m.type === 'video' || m.type === 'animated_gif') {
      const mp4 = (m.video_info?.variants ?? [])
        .filter((v) => v.content_type === 'video/mp4' && v.url)
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
      if (!mp4 && !m.media_url_https) continue;
      /** @type {import('../source-api.js').RawMedia} */
      const v = dims({ kind: m.type === 'animated_gif' ? 'animation' : 'video' }, w, h);
      if (mp4) v.url = mp4.url;
      if (m.media_url_https) v.posterUrl = m.media_url_https;
      if (m.video_info?.duration_millis) v.duration = Math.round(m.video_info.duration_millis / 1000);
      out.push(v);
    }
  }
  return out;
}

function dims(m, w, h) {
  if (w > 0) m.w = w;
  if (h > 0) m.h = h;
  return m;
}

/**
 * @param {any} tweet   unwrap 过的 Tweet
 * @param {string} channel
 * @returns {import('../source-api.js').RawItem | null}
 */
export function mapTweet(tweet, channel) {
  const screen = screenNameOf(tweet);
  if (!screen) return null;
  const legacy = tweet.legacy;
  const text = tweetText(tweet);
  const media = tweetMedia(tweet);
  if (!text && !media.length) return null;
  const views = Number(tweet.views?.count);
  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: tweet.rest_id,
    channel,
    url: `https://x.com/${screen}/status/${tweet.rest_id}`,
    author: `@${screen}`,
    media,
    metrics: {
      likes: legacy.favorite_count ?? 0,
      shares: legacy.retweet_count ?? 0,
      comments: legacy.reply_count ?? 0,
      ...(Number.isFinite(views) ? { views } : {}),
    },
    publishedAt: Date.parse(legacy.created_at),
  };
  if (text) item.text = text;
  if (legacy.possibly_sensitive) item.sensitive = true;
  return item;
}

/** 时间线响应 → RawItem[] */
export function mapTimeline(instructions, channel) {
  return tweetsFromInstructions(instructions)
    .map((t) => mapTweet(t, channel))
    .filter(Boolean);
}

/** 搜索 / 用户时间线响应里的 instructions。 */
export function instructionsOf(data) {
  return (
    data?.search_by_raw_query?.search_timeline?.timeline?.instructions ??
    data?.user?.result?.timeline?.timeline?.instructions ??
    data?.user?.result?.timeline_v2?.timeline?.instructions ??
    []
  );
}

// ---------- 请求 ----------

class QueryIdError extends Error {}

/** @param {import('../source-api.js').SourceContext} ctx */
function makeClient(ctx) {
  const { authToken, ct0 } = ctx.config;
  const clientUuid = randomUUID();
  const deviceId = randomUUID();
  const headers = () => ({
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    authorization: `Bearer ${BEARER}`,
    'x-csrf-token': ct0,
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'zh-cn',
    'x-client-uuid': clientUuid,
    'x-twitter-client-deviceid': deviceId,
    'x-client-transaction-id': randomBytes(16).toString('hex'),
    cookie: `auth_token=${authToken}; ct0=${ct0}`,
    'user-agent': USER_AGENT,
    origin: 'https://x.com',
    referer: 'https://x.com/',
    'content-type': 'application/json',
  });

  /** queryId 候选：手填 > 上次自动发现 > 内置 */
  const idsFor = (op) => {
    const discovered = ctx.state.get('queryIds')?.ids ?? {};
    return [...new Set([ctx.config.queryIds?.[op], discovered[op], ...QUERY_ID_CANDIDATES[op]].filter(Boolean))];
  };

  /** 一次 GraphQL 调用；所有候选 queryId 都失效 → QueryIdError */
  async function callOnce(op, { variables, features, fieldToggles, method = 'GET' }) {
    let lastErr = '';
    for (const queryId of idsFor(op)) {
      let feats = { ...features };
      for (let attempt = 0; attempt < 2; attempt++) {
        const params = new URLSearchParams({ variables: JSON.stringify(variables) });
        let body;
        if (method === 'GET') {
          params.set('features', JSON.stringify(feats));
          if (fieldToggles) params.set('fieldToggles', JSON.stringify(fieldToggles));
        } else {
          body = JSON.stringify({ features: feats, queryId, ...(fieldToggles ? { fieldToggles } : {}) });
        }
        const res = await ctx.fetch(`${API_BASE}/${queryId}/${op}?${params}`, {
          method,
          headers: headers(),
          body,
          proxy: true,
          timeoutMs: 30000,
        });
        const text = await res.text();
        if (res.status === 401 || res.status === 403) {
          throw new NeedsLoginError('x', `Cookie 无效或已过期（HTTP ${res.status}），请重新${LOGIN_HINT}`);
        }
        if (res.status === 429) throw new Error(`X 限流（HTTP 429），${op} 本轮放弃`);
        if (res.status === 404) {
          lastErr = `${queryId} HTTP 404`;
          break;
        }
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error(`X ${op} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
        }
        const errors = json.errors ?? [];
        // Cookie 失效时 POST 搜索会返回 200 + "…DenyLoggedOutUsers" 错误而不是 401
        if (errors.some((e) => [32, 89, 239, 353].includes(e.code) || /LoggedOut/i.test(e.message ?? ''))) {
          throw new NeedsLoginError('x', `Cookie 无效（${String(errors[0]?.message ?? '').slice(0, 80)}），请重新${LOGIN_HINT}`);
        }
        // features 有增删时 X 会报 "The following features cannot be null: a, b"：补上重试一次
        const missing = errors
          .map((e) => /features cannot be null:\s*(.+)$/i.exec(e.message ?? '')?.[1])
          .filter(Boolean)
          .flatMap((s) => s.split(',').map((x) => x.trim()));
        if (missing.length && attempt === 0) {
          for (const k of missing) feats[k] = true;
          continue;
        }
        if (errors.some((e) => e.extensions?.code === 'GRAPHQL_VALIDATION_FAILED')) {
          lastErr = `${queryId} ${errors[0].message}`;
          break;
        }
        const empty = !json.data || (!instructionsOf(json.data).length && !json.data.user?.result);
        if (!res.ok || (errors.length && empty)) {
          throw new Error(`X ${op} 失败（HTTP ${res.status}）：${errors.map((e) => e.message).join('; ') || text.slice(0, 120)}`);
        }
        return json.data;
      }
    }
    throw new QueryIdError(`X ${op} 的 queryId 全部失效：${lastErr}`);
  }

  /** 用登录 Cookie 抓 x.com 网页 JS 包，重新提取 queryId，缓存到 state。 */
  async function discoverQueryIds() {
    const cached = ctx.state.get('queryIds');
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return false; // 刚找过，别反复爬
    const targets = new Set(OPERATIONS);
    const found = {};
    const pageHeaders = { 'user-agent': USER_AGENT, cookie: `auth_token=${authToken}; ct0=${ct0}`, accept: 'text/html,*/*' };
    const html = await (await ctx.fetch('https://x.com/home', { headers: pageHeaders, proxy: true, timeoutMs: 30000 })).text();
    const queue = findScriptUrls(html, 'https://x.com/');
    const seen = new Set();
    while (queue.length && seen.size < DISCOVERY_MAX_FILES && Object.keys(found).length < targets.size) {
      const batch = queue.splice(0, 8).filter((u) => !seen.has(u));
      batch.forEach((u) => seen.add(u));
      await Promise.all(
        batch.map(async (u) => {
          try {
            const js = await (await ctx.fetch(u, { headers: { 'user-agent': USER_AGENT }, proxy: true, timeoutMs: 30000 })).text();
            extractQueryIds(js, targets, found);
            for (const next of findScriptUrls(js, u)) if (!seen.has(next)) queue.push(next);
          } catch {}
        }),
      );
    }
    ctx.state.set('queryIds', { ids: { ...(cached?.ids ?? {}), ...found }, at: Date.now() });
    ctx.log(`[x] 重新提取 queryId：${JSON.stringify(found)}（扫描 ${seen.size} 个 JS）`);
    return Object.keys(found).length > 0;
  }

  return {
    async call(op, req) {
      try {
        return await callOnce(op, req);
      } catch (err) {
        if (!(err instanceof QueryIdError)) throw err;
        if (!(await discoverQueryIds())) throw err;
        return callOnce(op, req);
      }
    },
  };
}

/** @param {string | {query: string, name?: string}} q */
const normQuery = (q) => (typeof q === 'string' ? { query: q, name: q } : { query: q.query, name: q.name ?? q.query });
/** @param {string | {user: string, name?: string}} u */
const normUser = (u) => {
  const screen = String(typeof u === 'string' ? u : u.user).replace(/^@/, '');
  return { screen, name: typeof u === 'string' ? `@${screen}` : (u.name ?? `@${screen}`) };
};

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const { authToken, ct0 } = ctx.config;
  if (!authToken || !ct0) throw new NeedsLoginError('x', LOGIN_HINT);
  const client = makeClient(ctx);
  const items = [];
  const failures = [];

  for (const raw of ctx.config.queries ?? []) {
    const { query, name: label } = normQuery(raw);
    try {
      const data = await client.call('SearchTimeline', {
        method: 'POST',
        variables: { rawQuery: query, count: PAGE_SIZE, querySource: 'typed_query', product: 'Top' },
        features: SEARCH_FEATURES,
      });
      items.push(...mapTimeline(instructionsOf(data), `X·${label}`));
    } catch (err) {
      if (err instanceof NeedsLoginError) throw err;
      failures.push(`搜索「${query}」：${err.message}`);
      ctx.log(`[x] ${failures.at(-1)}`);
    }
  }

  for (const raw of ctx.config.users ?? []) {
    const { screen, name: label } = normUser(raw);
    try {
      const userIds = ctx.state.get('userIds') ?? {};
      let userId = userIds[screen.toLowerCase()];
      if (!userId) {
        const data = await client.call('UserByScreenName', {
          variables: { screen_name: screen, withGrokTranslatedBio: false },
          features: USER_FEATURES,
          fieldToggles: { withAuxiliaryUserLabels: false },
        });
        userId = data?.user?.result?.rest_id;
        if (!userId) throw new Error('找不到该用户');
        ctx.state.set('userIds', { ...userIds, [screen.toLowerCase()]: userId });
      }
      const data = await client.call('UserTweets', {
        variables: { userId, count: PAGE_SIZE, includePromotedContent: false, withQuickPromoteEligibilityTweetFields: false, withVoice: true },
        features: USER_TWEETS_FEATURES,
        fieldToggles: { withArticlePlainText: false },
      });
      items.push(...mapTimeline(instructionsOf(data), `X·${label}`));
    } catch (err) {
      if (err instanceof NeedsLoginError) throw err;
      failures.push(`@${screen}：${err.message}`);
      ctx.log(`[x] ${failures.at(-1)}`);
    }
  }
  const total = (ctx.config.queries?.length ?? 0) + (ctx.config.users?.length ?? 0);
  if (total && failures.length === total) throw new Error(`X 全部请求失败：${failures[0]}`);
  return items;
}
