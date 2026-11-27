/** 源需要登录态（Cookie / 会话）但没配置或已失效：核心记录提示并跳过该源，不算故障。 */
export class NeedsLoginError extends Error {
  /** @param {string} source @param {string} hint 告诉用户该怎么补登录 */
  constructor(source, hint) {
    super(`${source} 需要登录：${hint}`);
    this.name = 'NeedsLoginError';
    this.source = source;
    this.hint = hint;
  }
}
