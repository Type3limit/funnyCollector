// 豆瓣小组：Rexxar 移动端 JSON 接口。免登录，配图需带 m.douban.com Referer。
export const name = 'douban';

const DOUBAN_REFERER = 'https://m.douban.com/';

/** 解析豆瓣时间字符串（YYYY-MM-DD HH:mm:ss，北京时间）。 */
export function parseDoubanTime(str) {
  const s = String(str ?? '').trim();
  if (!s) return Date.now();
  const iso = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(/\s+/, 'T')}+08:00` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Date.now();
}

/** 单条豆瓣小组话题 → RawItem（广告 / 缺失 id 返回 null）。 */
export function mapTopic(topic, channel) {
  if (!topic?.id || topic.is_ad) return null;
  const title = String(topic.title ?? '').trim();
  const abstract = String(topic.abstract ?? '').trim();
  /** @type {import('../source-api.js').RawMedia[]} */
  const media = [];
  for (const p of (topic.photos || []).slice(0, 9)) {
    const url = p?.image?.large?.url || p?.image?.normal?.url || p?.large?.url || p?.url;
    if (!url) continue;
    media.push({ kind: 'image', url, headers: { Referer: DOUBAN_REFERER } });
  }
  if (!title && !abstract && !media.length) return null;

  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: String(topic.id),
    channel,
    url: topic.url || `https://www.douban.com/group/topic/${topic.id}/`,
    media,
    metrics: {
      likes: Number(topic.reactions_count) || 0,
      comments: Number(topic.comments_count) || 0,
      shares: Number(topic.reshares_count) || 0,
    },
    publishedAt: parseDoubanTime(topic.create_time || topic.update_time),
  };
  if (title) item.title = title;
  if (abstract && abstract !== title) item.text = abstract;
  if (topic.author?.name) item.author = String(topic.author.name);
  return item;
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const groups = cfg.groups ?? [];
  const maxPerGroup = cfg.maxPerGroup ?? 20;

  const items = [];
  const seenInRun = new Set();
  const errors = [];

  for (const { id, name: gname } of groups) {
    const channel = `豆瓣·${gname}`;
    try {
      const res = await ctx.fetch(`https://m.douban.com/rexxar/api/v2/group/${encodeURIComponent(id)}/topics?count=${maxPerGroup}`, {
        headers: { Referer: `https://m.douban.com/group/${id}/` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      let count = 0;
      for (const topic of json.topics || []) {
        const tid = String(topic?.id || '');
        if (!tid || seenInRun.has(tid)) continue;
        const item = mapTopic(topic, channel);
        if (!item) continue;
        seenInRun.add(tid);
        items.push(item);
        count++;
      }
      ctx.log(`${channel}: ${count} 条`);
    } catch (err) {
      errors.push(err);
      ctx.log(`${channel} 失败: ${err.message}`);
    }
  }

  if (!items.length && errors.length) throw errors[0];
  return items;
}
