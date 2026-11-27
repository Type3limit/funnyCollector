// 热榜标题：知乎 / 百度 / 微博（微博需 Cookie）。只有标题，核心批量判定，低于 minFunny 丢弃。
import { createHash } from 'node:crypto';
import { NeedsLoginError } from '../errors.js';

export const name = 'hotlist';

/** @typedef {{title: string, url: string, rank: number}} HotEntry */

/** @param {any} json @returns {HotEntry[]} */
export function parseZhihu(json) {
  return (json?.data || [])
    .map((d, i) => {
      const t = d.target || {};
      // id 超过 2^53，JSON.parse 后精度丢失：优先从 url 字符串里取
      const qid = String(t.url || '').match(/questions\/(\d+)/)?.[1] ?? String(d.card_id || '').match(/^Q_(\d+)$/)?.[1];
      return { title: (t.title || '').trim(), url: qid ? `https://www.zhihu.com/question/${qid}` : '', rank: i + 1 };
    })
    .filter((e) => e.title && e.url);
}

/** @param {any} json @returns {HotEntry[]} */
export function parseBaidu(json) {
  const list = json?.data?.cards?.[0]?.content?.[0]?.content || [];
  return list
    .filter((d) => !d.isTop && d.word)
    .map((d, i) => ({
      title: d.word.trim(),
      url: d.url || `https://www.baidu.com/s?wd=${encodeURIComponent(d.word)}`,
      rank: Number.isFinite(d.index) ? d.index : i + 1,
    }));
}

/** @param {any} json @returns {HotEntry[]} */
export function parseWeibo(json) {
  return (json?.data?.realtime || [])
    .filter((d) => !d.is_ad && !d.ad_type && (d.word || d.note))
    .map((d, i) => {
      const word = (d.word || d.note).trim();
      return { title: word, url: `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${word}#`)}`, rank: i + 1 };
    });
}

/** @param {any} json @returns {HotEntry[]} */
export function parseBilibili(json) {
  return (json?.list || [])
    .filter((d) => d.stat_datas?.is_commercial !== '1' && (d.show_name || d.keyword))
    .map((d, i) => {
      const title = (d.show_name || d.keyword).trim();
      const kw = (d.keyword || d.show_name).trim();
      return {
        title,
        url: `https://search.bilibili.com/all?keyword=${encodeURIComponent(kw)}`,
        rank: Number.isFinite(d.pos) && d.pos > 0 ? d.pos : i + 1,
      };
    });
}

/** @param {any} json @returns {HotEntry[]} */
export function parseDouyin(json) {
  return (json?.word_list || [])
    .filter((d) => d.word)
    .map((d, i) => {
      const title = d.word.trim();
      return {
        title,
        url: `https://www.douyin.com/search/${encodeURIComponent(title)}`,
        rank: i + 1,
      };
    });
}

/** @param {any} json @returns {HotEntry[]} */
export function parseToutiao(json) {
  return (json?.data || [])
    .filter((d) => d.Title)
    .map((d, i) => {
      const title = d.Title.trim();
      return {
        title,
        url: d.ClusterIdStr
          ? `https://www.toutiao.com/trending/${d.ClusterIdStr}/`
          : d.Url || `https://so.toutiao.com/search?keyword=${encodeURIComponent(title)}`,
        rank: i + 1,
      };
    });
}

/** @param {any} json @returns {HotEntry[]} */
export function parseV2ex(json) {
  return (Array.isArray(json) ? json : [])
    .filter((d) => d?.title && d?.node?.name !== 'promotions')
    .map((d, i) => ({
      title: d.title.trim(),
      url: d.url || `https://www.v2ex.com/t/${d.id}`,
      rank: i + 1,
    }));
}

const PROVIDERS = {
  zhihu: { channel: '知乎热榜', url: 'https://api.zhihu.com/topstory/hot-lists/total?limit=50', parse: parseZhihu },
  baidu: { channel: '百度热搜', url: 'https://top.baidu.com/api/board?platform=wise&tab=realtime', parse: parseBaidu },
  bilibili: { channel: 'B站热搜', url: 'https://s.search.bilibili.com/main/hotword', parse: parseBilibili },
  douyin: { channel: '抖音热榜', url: 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/', parse: parseDouyin },
  toutiao: { channel: '头条热榜', url: 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc', parse: parseToutiao },
  v2ex: { channel: 'V2EX热门', url: 'https://www.v2ex.com/api/topics/hot.json', parse: parseV2ex, proxy: true },
  weibo: { channel: '微博热搜', url: 'https://weibo.com/ajax/side/hotSearch', parse: parseWeibo, cookie: 'weiboCookie' },
};

/** @param {string} provider @param {string} title */
export function hotlistSourceId(provider, title) {
  return `${provider}:${createHash('sha1').update(title).digest('hex').slice(0, 12)}`;
}

/**
 * @param {string} provider @param {HotEntry[]} entries @param {number} now
 * @returns {import('../source-api.js').RawItem[]}
 */
export function toItems(provider, entries, now) {
  const { channel } = PROVIDERS[provider];
  return entries.map((e) => ({
    sourceId: hotlistSourceId(provider, e.title),
    channel,
    url: e.url,
    title: e.title,
    media: [],
    metrics: { rank: e.rank },
    publishedAt: now,
    textOnly: true,
  }));
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const providers = cfg.providers || Object.keys(PROVIDERS);
  const now = Date.now();
  const items = [];
  const loginErrors = [];
  for (const p of providers) {
    const def = PROVIDERS[p];
    if (!def) {
      ctx.log(`未知热榜 provider: ${p}`);
      continue;
    }
    const headers = {};
    if (def.cookie) {
      if (!cfg[def.cookie]) {
        ctx.log(`${def.channel}: 没配置 ${def.cookie}，跳过`);
        loginErrors.push(new NeedsLoginError('hotlist', `${def.channel} 需要在 sources.hotlist.${def.cookie} 填浏览器 Cookie`));
        continue;
      }
      headers.Cookie = cfg[def.cookie];
      headers.Referer = 'https://weibo.com/';
    }
    try {
      const fetchOpts = def.proxy !== undefined ? { headers, proxy: def.proxy } : { headers };
      const res = await ctx.fetch(def.url, fetchOpts);
      if ((res.status === 401 || res.status === 403) && def.cookie) {
        await res.body?.cancel().catch(() => {});
        loginErrors.push(new NeedsLoginError('hotlist', `${def.channel} Cookie 失效（HTTP ${res.status}），请更新 sources.hotlist.${def.cookie}`));
        ctx.log(`${def.channel}: Cookie 失效（HTTP ${res.status}）`);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const got = toItems(p, def.parse(await res.json()), now);
      ctx.log(`${def.channel}: ${got.length} 条`);
      items.push(...got);
    } catch (err) {
      ctx.log(`${def.channel} 失败: ${err.message}`);
    }
  }
  if (loginErrors.length && loginErrors.length === providers.filter((p) => PROVIDERS[p]).length) throw loginErrors[0];
  return items;
}
