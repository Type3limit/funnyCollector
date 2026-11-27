// B站分区排行榜 + 热评。分区用新版 v2 分区 id（旧 tid 如 119/160 的排行榜自 2025-04 起不再更新）。
import { NeedsLoginError } from '../errors.js';

export const name = 'bilibili';

const REFERER = 'https://www.bilibili.com/';
const MAX_AGE_MS = 30 * 24 * 3600_000;
const MAX_COMMENT_FETCHES = 40;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {string} s */
const https = (s) => (s || '').replace(/^http:\/\//, 'https://').replace(/^\/\//, 'https://');

/**
 * 排行榜单条 → RawItem
 * @param {any} v  ranking/v2 data.list[i]
 * @param {number} rank  1 起
 * @param {string} channel
 * @param {{author?: string, text: string, likes?: number}[]} [comments]
 * @returns {import('../source-api.js').RawItem}
 */
export function mapVideo(v, rank, channel, comments = []) {
  const desc = (v.desc || '').replace(/\r\n?/g, '\n').trim();
  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: v.bvid,
    channel,
    url: `https://www.bilibili.com/video/${v.bvid}`,
    embed: `https://player.bilibili.com/player.html?bvid=${v.bvid}&autoplay=0`,
    title: v.title,
    author: v.owner?.name,
    media: v.pic ? [{ kind: 'image', url: https(v.pic), headers: { Referer: REFERER } }] : [],
    metrics: {
      views: v.stat?.view,
      likes: v.stat?.like,
      coins: v.stat?.coin,
      comments: v.stat?.reply,
      shares: v.stat?.share,
      rank,
    },
    publishedAt: (v.pubdate || 0) * 1000,
  };
  if (desc && desc !== '-' && desc !== v.title) item.text = [...desc].slice(0, 200).join('');
  if (!item.author) delete item.author;
  if (comments.length) item.comments = comments;
  return item;
}

/** reply/main 响应 → 热评 @param {any} json @param {number} n */
export function mapComments(json, n) {
  return (json?.data?.replies || [])
    .slice(0, n)
    .map((r) => ({ author: r.member?.uname, text: (r.content?.message || '').trim(), likes: r.like }))
    .filter((c) => c.text);
}

/** @param {Response} res */
async function json(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const perRanking = cfg.maxPerRanking ?? 30;
  const nComments = cfg.hotComments ?? 3;
  const headers = { Referer: REFERER };
  const now = Date.now();
  const items = [];
  // 评论接口被风控（HTTP 412 / code -412 / -352）后本次不再请求，免得封得更久；
  // 每次最多拉 40 个（核心默认一次只处理 40 条，其余下次再拉）
  let commentsBlocked = false;
  let commentFetches = 0;

  async function collectList(rawList, channel) {
    const list = (rawList || []).slice(0, perRanking);
    let stale = 0;
    for (const [i, v] of list.entries()) {
      if (now - v.pubdate * 1000 > MAX_AGE_MS) {
        stale++;
        continue;
      }
      let comments = [];
      // 已推送过的稿件核心会丢掉，不必再拉热评
      if (nComments > 0 && !commentsBlocked && commentFetches < MAX_COMMENT_FETCHES && !ctx.isSeen?.(v.bvid)) {
        commentFetches++;
        try {
          const res = await ctx.fetch(`https://api.bilibili.com/x/v2/reply/main?oid=${v.aid}&type=1&mode=3&ps=${Math.max(nComments, 3)}`, { headers });
          if (res.status === 412) {
            await res.body?.cancel().catch(() => {});
            throw Object.assign(new Error('HTTP 412'), { blocked: true });
          }
          const r = await json(res);
          if (r.code === 0) comments = mapComments(r, nComments);
          else if (r.code === -412 || r.code === -352) throw Object.assign(new Error(`code=${r.code}`), { blocked: true });
          else ctx.log(`热评 ${v.bvid} code=${r.code} ${r.message}`);
        } catch (err) {
          if (err.blocked) {
            commentsBlocked = true;
            ctx.log(`热评接口被风控（${err.message}），本次不再拉热评`);
          } else ctx.log(`热评 ${v.bvid} 失败: ${err.message}`);
        }
        await sleep(300);
      }
      items.push(mapVideo(v, i + 1, channel, comments));
    }
    ctx.log(`${channel}: ${list.length - stale} 条${stale ? `（跳过 ${stale} 条超过 30 天的旧稿）` : ''}`);
  }

  for (const { rid, name: rname } of cfg.rankings || []) {
    const channel = `B站·${rname}排行`;
    const data = await json(await ctx.fetch(`https://api.bilibili.com/x/web-interface/ranking/v2?rid=${rid}&type=all`, { headers }));
    if (data.code === -101) throw new NeedsLoginError('bilibili', '排行榜要求登录，接口策略变了');
    if (data.code !== 0) throw new Error(`排行榜 rid=${rid} code=${data.code} ${data.message}`);
    await collectList(data.data?.list, channel);
  }
  if (cfg.popular) {
    const data = await json(await ctx.fetch(`https://api.bilibili.com/x/web-interface/popular?ps=${perRanking}&pn=1`, { headers }));
    if (data.code !== 0) throw new Error(`综合热门 code=${data.code} ${data.message}`);
    await collectList(data.data?.list, 'B站·综合热门');
  }
  return items;
}
