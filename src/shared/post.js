// 统一的帖子结构：采集端产出、服务端校验/存储/下发都用这一份定义。

/** 允许的来源标识。 */
export const SOURCES = Object.freeze(['telegram', 'bilibili', 'tieba', 'hotlist', 'jandan', 'hupu', 'douban', 'lemmy', 'x']);

/** LLM 判定的内容类型。 */
export const CATEGORIES = Object.freeze(['梗图', '段子', '离谱新闻', '视频', '表情包', '其他']);

/** 媒体种类：animation = 无声循环短片（TG 的 GIF 实际是 mp4）。 */
export const MEDIA_KINDS = Object.freeze(['image', 'video', 'animation']);

/** 上传到服务端的媒体文件名：sha1(文件字节) + 扩展名。 */
export const MEDIA_NAME_RE = /^[0-9a-f]{40}\.(webp|jpg|png|gif|mp4|webm)$/;

/**
 * @typedef {object} MediaRef
 * @property {'image'|'video'|'animation'} kind
 * @property {string} [file]       已上传的原图/视频文件名（MEDIA_NAME_RE）；视频超限未上传时缺省
 * @property {string} [thumb]      缩略图 / 视频封面文件名（webp，长边 ≤ 480）
 * @property {number} [w]
 * @property {number} [h]
 * @property {number} [duration]   秒
 * @property {string} [remoteUrl]  未上传时的原始地址（前端只能外链打开）
 * @property {number} [size]       file 的字节数（采集端填）
 * @property {boolean} [remote]    true = 文件在媒体对等端（家里机器）,服务器只有登记,观看走 P2P/中转
 */

/**
 * LLM 判定结果。
 * @typedef {object} Judgement
 * @property {number} funny        0–10，好笑程度
 * @property {string} category     CATEGORIES 之一
 * @property {string[]} tags       ≤ 5 个短标签，不带 #
 * @property {string} summary      ≤ 30 字的一句话概括（纯图帖子拿它当标题）
 * @property {string} explain      梗解释；不需要背景就能 get 到笑点时为空串
 * @property {0|1|2|3} nsfw        0 安全 / 1 擦边 / 2 色情 / 3 露骨
 * @property {boolean} gore        血腥猎奇
 * @property {boolean} politics    政治敏感
 * @property {boolean} tragedy     灾难、死亡、刑案等严肃负面
 * @property {boolean} ad          广告 / 推广 / 引流
 * @property {string} model        做判定的模型 id
 */

/**
 * @typedef {object} Post
 * @property {string} id           `${source}:${sourceId}`
 * @property {string} source       SOURCES 之一
 * @property {string} sourceId     源内唯一 id（TG：`频道名/消息id`）
 * @property {string} channel      频道 / 分区名，如「每日沙雕墙」「B站·鬼畜排行」「知乎热榜」
 * @property {string} url          原帖链接
 * @property {string} [author]     投稿人 / UP 主 / 发帖人
 * @property {string} [title]
 * @property {string} [text]       纯文本（已去 HTML），保留换行
 * @property {MediaRef[]} media
 * @property {{emoji: string, count: number}[]} [reactions]
 * @property {{views?: number, likes?: number, comments?: number, shares?: number, coins?: number, rank?: number}} metrics
 * @property {number} engagement   0–1：本频道近期帖子里的互动分位（采集端算）
 * @property {{author?: string, text: string, likes?: number}[]} [comments]   热评 / 神评，≤ 5 条
 * @property {string} [embed]      可内嵌的播放器地址（B站）
 * @property {boolean} [sensitive] 源站自己标了敏感 / 打码（如 TG 网页预览的 blured）
 * @property {number} publishedAt  unix 毫秒
 * @property {number} collectedAt  unix 毫秒
 * @property {Judgement} ai
 */

/** @param {string} source @param {string} sourceId */
export function postId(source, sourceId) {
  return `${source}:${sourceId}`;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isStr = (v) => typeof v === 'string';

/**
 * 校验一条 Post（服务端 ingest 用）。
 * @param {any} post
 * @returns {string[]} 错误列表，空数组 = 合法
 */
export function validatePost(post) {
  const errors = [];
  if (!post || typeof post !== 'object') return ['post 不是对象'];
  if (!SOURCES.includes(post.source)) errors.push(`source 非法: ${post.source}`);
  if (!isStr(post.sourceId) || !post.sourceId) errors.push('sourceId 缺失');
  if (post.id !== postId(post.source, post.sourceId)) errors.push(`id 应为 ${postId(post.source, post.sourceId)}`);
  if (!isStr(post.channel) || !post.channel) errors.push('channel 缺失');
  if (!isStr(post.url) || !/^https?:\/\//.test(post.url)) errors.push('url 非法');
  for (const key of ['author', 'title', 'text', 'embed']) {
    if (post[key] !== undefined && !isStr(post[key])) errors.push(`${key} 应为字符串`);
  }
  if (!Array.isArray(post.media)) errors.push('media 应为数组');
  else {
    post.media.forEach((m, i) => {
      if (!m || !MEDIA_KINDS.includes(m.kind)) errors.push(`media[${i}].kind 非法`);
      for (const key of ['file', 'thumb']) {
        if (m?.[key] !== undefined && !MEDIA_NAME_RE.test(m[key])) errors.push(`media[${i}].${key} 文件名非法`);
      }
      if (m?.size !== undefined && !isNum(m.size)) errors.push(`media[${i}].size 应为数字`);
      if (m?.remote !== undefined && typeof m.remote !== 'boolean') errors.push(`media[${i}].remote 应为布尔`);
      if (m && !m.file && !m.thumb && !m.remoteUrl) errors.push(`media[${i}] 没有任何可展示的地址`);
    });
  }
  if (!post.metrics || typeof post.metrics !== 'object') errors.push('metrics 缺失');
  if (!isNum(post.engagement) || post.engagement < 0 || post.engagement > 1) errors.push('engagement 应在 0–1');
  if (!isNum(post.publishedAt)) errors.push('publishedAt 应为毫秒时间戳');
  if (!isNum(post.collectedAt)) errors.push('collectedAt 应为毫秒时间戳');
  const ai = post.ai;
  if (!ai || typeof ai !== 'object') errors.push('ai 缺失');
  else {
    if (!isNum(ai.funny) || ai.funny < 0 || ai.funny > 10) errors.push('ai.funny 应在 0–10');
    if (!CATEGORIES.includes(ai.category)) errors.push(`ai.category 非法: ${ai.category}`);
    if (!Array.isArray(ai.tags) || !ai.tags.every(isStr)) errors.push('ai.tags 应为字符串数组');
    if (![0, 1, 2, 3].includes(ai.nsfw)) errors.push('ai.nsfw 应为 0–3');
    for (const key of ['gore', 'politics', 'tragedy', 'ad']) {
      if (typeof ai[key] !== 'boolean') errors.push(`ai.${key} 应为布尔`);
    }
    for (const key of ['summary', 'explain', 'model']) {
      if (!isStr(ai[key])) errors.push(`ai.${key} 应为字符串`);
    }
  }
  return errors;
}
