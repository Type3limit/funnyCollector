// Lemmy 海外梗图/搞笑社区（lemmy.world JSON API，走代理）。免登录。
export const name = 'lemmy';

/** 判断链接或 MIME 是否指向图片。 */
export function isImageUrl(url, contentType) {
  if (String(contentType || '').toLowerCase().startsWith('image/')) return true;
  return /\.(?:jpg|jpeg|png|webp|gif)(?:\?.*)?$/i.test(String(url || ''));
}

/** Lemmy postView → RawItem（过滤删除/置顶/NSFW 及无图无正文纯外链）。 */
export function mapPost(view, channel, instance = 'https://lemmy.world') {
  const p = view?.post;
  const c = view?.counts;
  if (!p?.id || p.removed || p.deleted || p.featured_community || p.featured_local || p.nsfw) return null;

  /** @type {import('../source-api.js').RawMedia[]} */
  const media = [];
  if (p.url && isImageUrl(p.url, p.url_content_type)) {
    media.push({ kind: 'image', url: p.url });
  } else if (p.thumbnail_url) {
    media.push({ kind: 'image', url: p.thumbnail_url });
  }
  const title = String(p.name ?? '').trim();
  const body = String(p.body ?? '').trim();
  if (!media.length && !body && !title) return null;
  // 纯外链（非图片且无正文也没有缩略图）通常是新闻/视频外链，跳过免得干扰
  if (p.url && !media.length && !body) return null;

  const publishedAt = Date.parse(p.published);
  /** @type {import('../source-api.js').RawItem} */
  const item = {
    sourceId: String(p.id),
    channel,
    url: p.ap_id || `${instance.replace(/\/+$/, '')}/post/${p.id}`,
    media,
    metrics: {
      likes: Number(c?.upvotes) || 0,
      comments: Number(c?.comments) || 0,
    },
    publishedAt: Number.isFinite(publishedAt) ? publishedAt : Date.now(),
  };
  if (title) item.title = title;
  if (body && body !== title) item.text = body;
  if (view.creator?.name) item.author = String(view.creator.name);
  return item;
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const instance = String(cfg.instance ?? 'https://lemmy.world').replace(/\/+$/, '');
  const communities = cfg.communities ?? [];
  const maxPerCommunity = cfg.maxPerCommunity ?? 15;
  const sort = cfg.sort ?? 'Hot';

  const items = [];
  const seenInRun = new Set();
  const errors = [];

  for (const comm of communities) {
    const cname = typeof comm === 'string' ? comm : comm.name;
    const label = typeof comm === 'string' ? comm : comm.label || comm.name;
    const channel = `Lemmy·${label}`;
    try {
      const url = `${instance}/api/v3/post/list?community_name=${encodeURIComponent(cname)}&sort=${encodeURIComponent(sort)}&limit=${maxPerCommunity}`;
      const res = await ctx.fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      let count = 0;
      for (const view of json.posts || []) {
        const pid = String(view?.post?.id || '');
        if (!pid || seenInRun.has(pid)) continue;
        const item = mapPost(view, channel, instance);
        if (!item) continue;
        seenInRun.add(pid);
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
