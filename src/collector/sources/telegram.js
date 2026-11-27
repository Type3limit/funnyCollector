// Telegram 调度：有 apiId + apiHash + 会话文件时走 MTProto（懒加载 GramJS），否则走网页预览。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NeedsLoginError } from '../errors.js';
import { fetchChannelWeb } from './telegram-web.js';

export const name = 'telegram';

/** @param {import('../source-api.js').SourceContext} ctx */
export async function collect(ctx) {
  const cfg = ctx.config || {};
  const channels = cfg.channels || [];
  const windowSize = cfg.maxPostsPerRun ?? 40;
  const totalBudget = Math.max(1, Math.min(windowSize, ctx.limit ?? Infinity));
  const perChannel = Math.max(1, Math.ceil(totalBudget / Math.max(1, channels.length)));
  const useMtproto = !!(cfg.apiId && cfg.apiHash && existsSync(join(ctx.secretsDir, 'telegram.session')));

  /** @type {{fetchChannel(username: string, name: string, maxNew: number, windowSize?: number): Promise<any[]>, close(): Promise<void>} | null} */
  let client = null;
  if (useMtproto) {
    const { openMtproto } = await import('./telegram-mtproto.js');
    client = await openMtproto(ctx);
  }
  ctx.log(`模式: ${useMtproto ? 'MTProto' : '网页预览'}，${channels.length} 个频道`);

  const items = [];
  const errors = [];
  try {
    for (const { username, name: channelName } of channels) {
      const allow = Math.min(perChannel, totalBudget - items.length);
      if (allow <= 0) break;
      try {
        const got = client
          ? await client.fetchChannel(username, channelName, allow, windowSize)
          : await fetchChannelWeb(ctx, username, channelName, allow);
        ctx.log(`@${username}: ${got.length} 条`);
        items.push(...got);
      } catch (err) {
        errors.push(err);
        if (err instanceof NeedsLoginError) ctx.log(`@${username} 需要登录：${err.hint}`);
        else ctx.log(`@${username} 失败: ${err.message}`);
      }
    }
  } finally {
    await client?.close().catch((err) => ctx.log(`MTProto 关闭失败: ${err.message}`));
  }
  if (!items.length && errors.length) throw errors[0];
  return items;
}
