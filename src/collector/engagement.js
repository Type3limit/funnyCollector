// 互动分：raw = ln(1 + 赞 + Σ表情回应 + 2×评论 + 投币 + 分享)，再取本频道近 300 条的分位。纯函数。

export const MIN_HISTORY = 10;

/** @param {{metrics?: any, reactions?: {count: number}[]}} item */
export function rawEngagement(item) {
  const m = item.metrics || {};
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const reactions = (item.reactions || []).reduce((s, r) => s + n(r.count), 0);
  return Math.log(1 + n(m.likes) + reactions + 2 * n(m.comments) + n(m.coins) + n(m.shares));
}

/**
 * 中位秩分位：(小于 x 的个数 + 0.5×等于 x 的个数) / n；历史不足 10 条时给 0.5。
 * @param {number} raw
 * @param {number[]} history
 */
export function engagementPercentile(raw, history) {
  if (history.length < MIN_HISTORY) return 0.5;
  let below = 0;
  let equal = 0;
  for (const v of history) {
    if (v < raw) below++;
    else if (v === raw) equal++;
  }
  return Math.min(1, Math.max(0, (below + 0.5 * equal) / history.length));
}
