// 煎蛋网（jandan.net）：4 小时热榜 + 无聊图 + 树洞，附带高赞吐槽。免登录。
import { NeedsLoginError } from '../errors.js';

export const name = 'jandan';

const MAX_TUCAO_FETCHES = 25;
const TUCAO_DELAY_MS = 150;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const BOARDS = {
  top4hr: { url: 'https://api.jandan.net/api/v1/top/4hr', defaultChannel: '煎蛋·热榜' },
  pic: { url: 'https://api.jandan.net/api/v1/comment/list/26402', defaultChannel: '煎蛋·无聊图' },
  treehole: { url: 'https://api.jandan.net/api/v1/comment/list/102312', defaultChannel: '煎蛋·树洞' },
  suishoupai: { url: 'https://api.jandan.net/api/v1/comment/list/21183', defaultChannel: '煎蛋·随手拍' },
};

const httpsUrl = (u) => String(u || '').replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');

/** 清理煎蛋正文里的 #img# 占位符与 HTML 标签。 */
export function cleanContent(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?p(?:\s[^>]*)?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/#img#/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 新浪图床需要 weibo.com Referer 才不返回 403，其余带 jandan.net。 */
export function imageHeaders(url) {
  try {
    const host = new URL(url).hostname;
    if (/(^|\.)sinaimg\.cn$/i.test(host)) return { Referer: 'https://weibo.com/' };
  } catch {}
  return { Referer: 'https://jandan.net/' };
}

/** 吐槽响应 → 热评（hot 优先，其余按 vote_positive 降序，去重）。 */
export function mapTucao(json, n) {
  const hot = Array.isArray(json?.data?.hot) ? json.data.hot : [];
  const list = Array.isArray(json?.data?.list) ? [...json.data.list].sort((a, b) => (b.vote_positive || 0) - (a.vote_positive || 0)) : [];
  const seen = new Set();
  const out = [];
  for (const t of [...hot, ...list]) {
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    const text = cleanContent(t.content);
    if (!text) continue;
    const c = { text };
    if (t.author) c.author = String(t.author);
    if (Number(t.vote_positive) > 0) c.likes = Number(t.vote_positive);
    out.push(c);
    if (out.length >= n) break;
  }
  return out;
}

/** 单条煎蛋评论/投稿 → RawItem（无文无图返回 null）。 */
export function mapEntry(entry, defaultChannel, comments = []) {
  if (!entry?.id) return null;
  const text = cleanContent(entry.content);
  /** @type {import('../source-api.js').RawMedia[]} */
  const media = [];
  for (const im of entry.images || []) {
    const u = httpsUrl(im?.full_url || im?.url);
    if (!u) continue;
    media.push({ kind: 'image', url: u, headers: imageHeaders(u) });
  }
  if (!text && !media.length) return null;

  const parsedDate = Date.parse(entry.date);
  const publishedAt = Number.isFinite(parsedDate)
    ? parsedDate
    : Number(entry.date_unix) > 0
      ? Number(entry.date_unix) * 1000
      : Date.now();

  const channel = entry.post_title ? `煎蛋·${String(entry.post_title).trim()}` : defaultChannel;
  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: String(entry.id),
    channel,
    url: `https://jandan.net/t/${entry.id}`,
    media,
    metrics: {
      likes: Number(entry.vote_positive) || 0,
      comments: Number(entry.sub_comment_count) || 0,
    },
    publishedAt,
  };
  if (entry.author) item.author = String(entry.author);
  if (text) item.text = text;
  if (comments.length) item.comments = comments;
  return item;
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const boards = cfg.boards ?? ['top4hr', 'pic', 'treehole'];
  const maxPerBoard = cfg.maxPerBoard ?? 30;
  const nComments = cfg.hotComments ?? 3;

  const items = [];
  const seenInRun = new Set();
  const errors = [];
  let tucaoFetches = 0;

  for (const key of boards) {
    const def = BOARDS[key];
    if (!def) {
      ctx.log(`未知煎蛋板块: ${key}`);
      continue;
    }
    try {
      const res = await ctx.fetch(def.url);
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        throw new NeedsLoginError('jandan', `煎蛋接口被拒绝（HTTP ${res.status}）`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.code !== 0) throw new Error(`code=${json.code} ${json.msg || ''}`.trim());

      let count = 0;
      for (const entry of (json.data || []).slice(0, maxPerBoard)) {
        const id = String(entry?.id || '');
        if (!id || seenInRun.has(id)) continue;
        const pos = Number(entry.vote_positive) || 0;
        const neg = Number(entry.vote_negative) || 0;
        if (neg >= 10 && neg > pos) continue;

        let comments = [];
        if (nComments > 0 && Number(entry.sub_comment_count) > 0 && tucaoFetches < MAX_TUCAO_FETCHES && !ctx.isSeen?.(id)) {
          tucaoFetches++;
          try {
            const tr = await ctx.fetch(`https://api.jandan.net/api/v1/tucao/list/${id}`);
            if (tr.ok) {
              const tj = await tr.json();
              if (tj.code === 0) comments = mapTucao(tj, nComments);
            } else {
              await tr.body?.cancel().catch(() => {});
            }
          } catch (err) {
            ctx.log(`吐槽 ${id} 失败: ${err.message}`);
          }
          await sleep(TUCAO_DELAY_MS);
        }

        const item = mapEntry(entry, def.defaultChannel, comments);
        if (!item) continue;
        seenInRun.add(id);
        items.push(item);
        count++;
      }
      ctx.log(`${def.defaultChannel}: ${count} 条`);
    } catch (err) {
      errors.push(err);
      ctx.log(`${def.defaultChannel} 失败: ${err.message}`);
    }
  }

  if (!items.length && errors.length) throw errors[0];
  return items;
}
