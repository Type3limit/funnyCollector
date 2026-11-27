// 排序公式（与契约逐字对应），纯函数，无状态。

/** @typedef {{up: number, down: number, fav: number}} FeedbackCounts */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 某个 key（频道 `${source}/${channel}` 或标签）的偏好权重，−2..2。
 * @param {Partial<FeedbackCounts>} [c]
 */
export function weight(c) {
  const up = c?.up ?? 0;
  const down = c?.down ?? 0;
  const fav = c?.fav ?? 0;
  return clamp((3 * (up + 2 * fav - down)) / (up + fav + down + 5), -2, 2);
}

/**
 * 频道权重 + 标签权重均值，−3..3。
 * @param {Partial<FeedbackCounts>|undefined} channelCounts
 * @param {(Partial<FeedbackCounts>|undefined)[]} tagCounts  帖子每个标签各一项
 */
export function prefAdj(channelCounts, tagCounts) {
  const tagMean = tagCounts.length ? tagCounts.reduce((s, c) => s + weight(c), 0) / tagCounts.length : 0;
  return clamp(weight(channelCounts) + tagMean, -3, 3);
}

/**
 * @param {number} funny       ai.funny 0–10
 * @param {number} engagement  0–1
 * @param {number} adj         prefAdj
 */
export function base(funny, engagement, adj) {
  return Math.max(0.1, funny + 2 * engagement + adj);
}

/**
 * 可持久化的热度：ln(base) + ln2·小时数/半衰期。排序等价于指数时间衰减。
 * @param {number} baseValue
 * @param {number} publishedAt   unix 毫秒
 * @param {number} halfLifeHours
 */
export function hot(baseValue, publishedAt, halfLifeHours) {
  return Math.log(baseValue) + (Math.LN2 * (publishedAt / 3_600_000)) / halfLifeHours;
}
