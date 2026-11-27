// 百度贴吧：PC 网页匿名 403，改走安卓客户端接口 /c/f/frs/page（表单 + md5 签名）。
// 先匿名；被拦再带 config.bduss；还不行 → NeedsLoginError。

import { createHash } from 'node:crypto';
import { NeedsLoginError } from '../errors.js';

export const name = 'tieba';

const HOSTS = ['http://tiebac.baidu.com', 'http://c.tieba.baidu.com'];
const CLIENT_VERSION = '12.57.4.2';
const LOGIN_HINT = '浏览器登录 tieba.baidu.com 后，把 Cookie 里的 BDUSS 值填到 sources.tieba.bduss';

/** 客户端签名：按键名排序拼 "k=v"，加盐 md5，大写。 */
export function signParams(params) {
  const raw = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('');
  return createHash('md5').update(`${raw}tiebaclient!!!`, 'utf8').digest('hex').toUpperCase();
}

/**
 * @param {string} kw  吧名（不带「吧」）
 * @param {string} [bduss]
 */
export function buildFrsForm(kw, bduss) {
  /** @type {Record<string, string>} */
  const params = {
    _client_type: '2',
    _client_version: CLIENT_VERSION,
    kw,
    pn: '1',
    q_type: '2',
    rn: '30',
    scr_dip: '2.0',
    scr_h: '1920',
    scr_w: '1080',
    sort_type: '0',
    with_group: '0',
  };
  if (bduss) params.BDUSS = bduss;
  params.sign = signParams(params);
  return new URLSearchParams(params);
}

const isOn = (v) => v != null && v !== 0 && v !== '0' && v !== false;

/** 置顶 / 广告 / 直播 / 公告帖不要。 */
export function isSkippedThread(t) {
  return (
    !t?.tid ||
    isOn(t.is_top) ||
    isOn(t.is_membertop) ||
    isOn(t.is_tiebaplus_ad) ||
    isOn(t.is_notice) ||
    Boolean(t.ala_info) ||
    Boolean(t.live_info) ||
    Boolean(t.app_code)
  );
}

/** abstract：[{type, text}] 或字符串 → 纯文本 */
export function abstractText(abs) {
  if (typeof abs === 'string') return abs.trim();
  if (!Array.isArray(abs)) return '';
  return abs
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim();
}

/**
 * frs/page 响应 → RawItem[]
 * @param {any} json
 * @param {string} kw
 * @returns {import('../source-api.js').RawItem[]}
 */
export function mapFrs(json, kw) {
  const users = new Map((json?.user_list ?? []).map((u) => [String(u.id), u]));
  const channel = `${kw}吧`;
  const items = [];
  for (const t of json?.thread_list ?? []) {
    if (isSkippedThread(t)) continue;
    const tid = String(t.tid);
    /** @type {import('../source-api.js').RawMedia[]} */
    const media = [];
    for (const m of t.media ?? []) {
      const url = m.src_pic || m.big_pic || m.origin_pic;
      if (Number(m.type) !== 3 || !url) continue;
      media.push(withDims({ kind: 'image', url }, m.width, m.height));
    }
    const v = t.video_info;
    if (v?.video_url) {
      const vid = withDims({ kind: 'video', url: v.video_url }, v.video_width, v.video_height);
      if (v.thumbnail_url) vid.posterUrl = v.thumbnail_url;
      if (Number(v.video_duration) > 0) vid.duration = Number(v.video_duration);
      if (Number(v.video_length) > 0) vid.size = Number(v.video_length);
      media.push(vid);
    }
    const user = users.get(String(t.author_id));
    const author = user?.name_show || user?.name || t.author?.name_show || t.author?.name;
    const text = abstractText(t.abstract);
    const title = String(t.title ?? '').trim();
    /** @type {import('../source-api.js').RawItem} */
    const item = {
      sourceId: tid,
      channel,
      url: `https://tieba.baidu.com/p/${tid}`,
      media,
      metrics: {
        comments: Number(t.reply_num) || 0,
        likes: Number(t.agree_num ?? t.agree?.agree_num) || 0,
        views: Number(t.view_num) || 0,
      },
      publishedAt: Number(t.create_time) * 1000,
    };
    // 无标题帖（is_ntitle）的 title 只是正文开头
    if (title && !isOn(t.is_ntitle)) item.title = title;
    if (text) item.text = text;
    else if (title && isOn(t.is_ntitle)) item.text = title;
    if (author) item.author = author;
    items.push(item);
  }
  return items;
}

function withDims(m, w, h) {
  if (Number(w) > 0) m.w = Number(w);
  if (Number(h) > 0) m.h = Number(h);
  return m;
}

/** 响应是否算"被拦"（需要登录 / 风控）。 */
export function isBlocked(status, json) {
  if (status === 403 || status === 401) return true;
  if (!json || typeof json !== 'object') return true;
  if (String(json.error_code ?? '0') !== '0') return true;
  return !Array.isArray(json.thread_list);
}

/**
 * @param {import('../source-api.js').SourceContext} ctx
 * @param {string} kw
 * @param {string} [bduss]
 */
async function requestFrs(ctx, kw, bduss) {
  let last = '';
  for (const host of HOSTS) {
    try {
      const res = await ctx.fetch(`${host}/c/f/frs/page`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': `bdtb for Android ${CLIENT_VERSION}`,
          ...(bduss ? { Cookie: `BDUSS=${bduss}` } : {}),
        },
        body: buildFrsForm(kw, bduss),
        timeoutMs: 20000,
      });
      const body = await res.text();
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
      if (!isBlocked(res.status, json)) return { json };
      last = `HTTP ${res.status} ${json ? `error_code=${json.error_code} ${json.error_msg ?? ''}` : body.slice(0, 80)}`;
    } catch (err) {
      last = String(err?.message ?? err);
    }
  }
  return { error: last };
}

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const forums = (ctx.config.forums ?? []).map((f) => String(f).replace(/吧$/, '')).filter(Boolean);
  const bduss = String(ctx.config.bduss ?? '').trim();
  const items = [];
  let blocked = 0;
  for (const kw of forums) {
    let r = await requestFrs(ctx, kw);
    if (r.error && bduss) {
      ctx.log(`[tieba] ${kw}吧 匿名被拦（${r.error}），改用 BDUSS`);
      r = await requestFrs(ctx, kw, bduss);
    }
    if (r.error) {
      blocked++;
      ctx.log(`[tieba] ${kw}吧 获取失败：${r.error}`);
      continue;
    }
    items.push(...mapFrs(r.json, kw));
  }
  if (forums.length && blocked === forums.length) {
    throw new NeedsLoginError('tieba', bduss ? `BDUSS 可能已失效，${LOGIN_HINT}` : LOGIN_HINT);
  }
  return items;
}
