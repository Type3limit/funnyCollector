// 虎扑步行街：移动端列表 JSON + 帖子页 __NEXT_DATA__（正文 / 配图 / 亮评）。免登录。
export const name = 'hupu';

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DETAIL_DELAY_MS = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const httpsUrl = (u) => String(u || '').replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');

const decodeEntities = (s) =>
  String(s ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');

/** 解析虎扑相对时间字符串，无法解析返回 now。 */
export function parseRelativeTime(str, now = Date.now()) {
  const s = String(str ?? '').trim();
  if (!s) return now;
  if (s === '刚刚') return now;
  let m = /^(\d+)\s*分钟前$/.exec(s);
  if (m) return now - Number(m[1]) * 60_000;
  m = /^(\d+)\s*小时前$/.exec(s);
  if (m) return now - Number(m[1]) * 3_600_000;
  m = /^昨天\s*(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(now - 86_400_000);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return d.getTime();
  }
  m = /^(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) {
    const d = new Date(now);
    d.setMonth(Number(m[1]) - 1, Number(m[2]));
    d.setHours(12, 0, 0, 0);
    if (d.getTime() > now + 86_400_000) d.setFullYear(d.getFullYear() - 1);
    return d.getTime();
  }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) {
    const t = Date.parse(`${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T12:00:00+08:00`);
    if (Number.isFinite(t)) return t;
  }
  return now;
}

/** 从虎扑正文 HTML 提取纯文本与配图（过滤表情与装饰小图）。 */
export function extractHtmlContent(html) {
  const raw = String(html ?? '');
  const seen = new Set();
  /** @type {import('../source-api.js').RawMedia[]} */
  const media = [];
  for (const m of raw.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const origin = /data-origin=["']([^"']+)["']/i.exec(tag)?.[1];
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    const url = httpsUrl(origin || src);
    if (!url || !/^https?:\/\//.test(url)) continue;
    if (/emotion|ornament|\/emoji\/|badge/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    media.push({ kind: 'image', url });
  }
  const text = decodeEntities(
    raw
      .replace(/\r\n?/g, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(?:p|div|li|blockquote)(?:\s[^>]*)?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, media };
}

/** 从移动端帖子 HTML 的 __NEXT_DATA__ 解析正文详情与亮评。 */
export function parseThreadPage(html) {
  const m = String(html ?? '').match(/<script\s+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return { detail: null, lights: [] };
  try {
    const nd = JSON.parse(m[1]);
    const pp = nd?.props?.pageProps || {};
    return {
      detail: pp.threadInfo?.t_detail ?? null,
      lights: Array.isArray(pp.initialRepliesData?.lightReplies) ? pp.initialRepliesData.lightReplies : [],
    };
  } catch {
    return { detail: null, lights: [] };
  }
}

/** 列表项 + 详情页解析结果 → RawItem。 */
export function mapThread(summary, parsed, channel, now = Date.now(), nComments = 3) {
  const tid = summary?.tid;
  if (!tid) return null;
  const detail = parsed?.detail;
  const title = String(detail?.title || summary.title || '').trim();
  const { text, media } = extractHtmlContent(detail?.content);
  if (!title && !text && !media.length) return null;

  const comments = (parsed?.lights || [])
    .filter((r) => !r?.isHidden && !r?.isDelete)
    .map((r) => ({
      author: r.user?.username ? String(r.user.username) : undefined,
      text: extractHtmlContent(r.content).text,
      likes: Number(r.allLightCount ?? r.light) || 0,
    }))
    .filter((c) => c.text)
    .sort((a, b) => b.likes - a.likes)
    .slice(0, nComments)
    .map((c) => {
      const out = { text: c.text };
      if (c.author) out.author = c.author;
      if (c.likes > 0) out.likes = c.likes;
      return out;
    });

  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: String(tid),
    channel,
    url: `https://bbs.hupu.com/${tid}.html`,
    media,
    metrics: {
      views: Number(detail?.hits) || 0,
      likes: Number(detail?.rcmd ?? summary.recommendNum) || 0,
      comments: Number(detail?.replies ?? summary.replies) || 0,
      shares: Number(detail?.share) || 0,
    },
    publishedAt: parseRelativeTime(summary.time, now),
  };
  if (title) item.title = title;
  if (text && text !== title) item.text = text;
  const author = detail?.user?.username || summary.username;
  if (author) item.author = String(author);
  if (comments.length) item.comments = comments;
  return item;
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const topics = cfg.topics ?? [{ id: 34, name: '步行街主干道' }];
  const pages = Math.max(1, cfg.pages ?? 2);
  const nComments = cfg.hotComments ?? 3;
  const maxDetailFetches = Math.max(1, Math.min(cfg.maxPerRun ?? 20, ctx.limit ?? 20));
  const now = Date.now();

  const items = [];
  const seenInRun = new Set();
  const errors = [];
  let detailFetches = 0;

  for (const { id: topicId, name: tname } of topics) {
    const channel = `虎扑·${tname}`;
    let topicCount = 0;
    try {
      for (let page = 1; page <= pages; page++) {
        const res = await ctx.fetch(`https://m.hupu.com/api/v2/bbs/topicThreads?topicId=${topicId}&page=${page}`, {
          headers: { Referer: 'https://m.hupu.com/' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const threads = json.data?.topicThreads || [];
        for (const t of threads) {
          const tid = String(t?.tid || '');
          if (!tid || seenInRun.has(tid)) continue;
          seenInRun.add(tid);
          if (ctx.isSeen?.(tid)) continue;

          let parsed = null;
          if (detailFetches < maxDetailFetches) {
            detailFetches++;
            try {
              const dr = await ctx.fetch(`https://m.hupu.com/bbs/${tid}.html`, {
                headers: { 'user-agent': MOBILE_UA, Referer: 'https://m.hupu.com/' },
              });
              if (dr.ok) parsed = parseThreadPage(await dr.text());
              else await dr.body?.cancel().catch(() => {});
            } catch (err) {
              ctx.log(`帖子 ${tid} 详情失败: ${err.message}`);
            }
            await sleep(DETAIL_DELAY_MS);
          }

          const item = mapThread(t, parsed, channel, now, nComments);
          if (!item) continue;
          items.push(item);
          topicCount++;
        }
      }
      ctx.log(`${channel}: ${topicCount} 条`);
    } catch (err) {
      errors.push(err);
      ctx.log(`${channel} 失败: ${err.message}`);
    }
  }

  if (!items.length && errors.length) throw errors[0];
  return items;
}
