#!/usr/bin/env node
// Telegram 登录向导：生成 .secrets/telegram.session，供采集端用 MTProto 读取频道（含网页预览看不到的频道）。
// 用法：npm run tg:login

import { createInterface } from 'node:readline/promises';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/collector/sources/telegram-mtproto.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'config', 'collector.json');
const EXAMPLE = join(ROOT, 'config', 'collector.example.json');
const SESSION = join(ROOT, '.secrets', 'telegram.session');

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
// 用异步迭代器读行：管道输入时提前到达的行会被缓存，不会丢
const lines = rl[Symbol.asyncIterator]();
let muted = false;
let inputClosed = false;
// 输密码时不回显
const origWrite = /** @type {any} */ (rl)._writeToOutput?.bind(rl);
if (origWrite) /** @type {any} */ (rl)._writeToOutput = (s) => (muted ? undefined : origWrite(s));

/** @param {string} q */
async function ask(q, { secret = false } = {}) {
  process.stdout.write(q);
  muted = secret;
  try {
    const { value, done } = await lines.next();
    if (done) {
      inputClosed = true;
      throw new Error('输入已结束，已取消');
    }
    if (secret) process.stdout.write('\n');
    return String(value).trim();
  } finally {
    muted = false;
  }
}

async function loadConfig() {
  if (!existsSync(CONFIG)) {
    await copyFile(EXAMPLE, CONFIG);
    console.log(`未找到 config/collector.json，已从 collector.example.json 复制一份（其它项稍后自行修改）。`);
  }
  return JSON.parse(await readFile(CONFIG, 'utf8'));
}

async function main() {
  console.log('=== 乐子收集器 · Telegram 登录 ===\n');
  const config = await loadConfig();
  const tg = (config.sources ??= {}).telegram ??= {};

  if (!tg.apiId || !tg.apiHash) {
    console.log('需要 Telegram API 凭据（每个账号一份，免费）：');
    console.log('  1. 浏览器打开 https://my.telegram.org ，用手机号登录（验证码发到 Telegram App 里）');
    console.log('  2. 点 "API development tools"，随便填 App title / Short name（如 funcollector），Platform 选 Desktop');
    console.log('  3. 创建后页面上会显示 App api_id（一串数字）和 App api_hash（32 位字母数字）\n');
    while (!(Number(tg.apiId) > 0)) tg.apiId = Number(await ask('请输入 api_id：'));
    while (!/^[0-9a-f]{32}$/i.test(tg.apiHash ?? '')) tg.apiHash = await ask('请输入 api_hash（32 位）：');
    await writeFile(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
    console.log('已写入 config/collector.json 的 sources.telegram.apiId / apiHash。\n');
  } else {
    console.log(`使用 config/collector.json 里的 apiId = ${tg.apiId}\n`);
  }

  const socks = tg.proxy === false ? undefined : config.proxy?.socks;
  console.log(socks ? `通过代理 ${socks} 连接 Telegram …` : '直连 Telegram（sources.telegram.proxy = false）…');

  let session = existsSync(SESSION) ? (await readFile(SESSION, 'utf8')).trim() : '';
  client = await createClient({ apiId: tg.apiId, apiHash: tg.apiHash, session, socks });
  await client.connect();

  if (session && (await client.checkAuthorization())) {
    const me = await client.getMe();
    const again = await ask(`已有可用登录（${me.firstName ?? ''} ${me.username ? '@' + me.username : ''}），要重新登录吗？[y/N] `);
    if (/^y/i.test(again)) {
      await client.destroy();
      session = '';
      client = await createClient({ apiId: tg.apiId, apiHash: tg.apiHash, session: '', socks });
      await client.connect();
    }
  }

  if (!(await client.checkAuthorization())) {
    await client.start({
      phoneNumber: () => ask('请输入手机号（带国家区号，如 +8613800138000）：'),
      phoneCode: () => ask('请输入 Telegram 发来的登录验证码（在 Telegram App 的官方通知里，不是短信）：'),
      password: (hint) => ask(`该账号开启了两步验证，请输入密码${hint ? `（提示：${hint}）` : ''}：`, { secret: true }),
      onError: async (err) => {
        if (inputClosed) return true; // 输入已关闭（Ctrl+C / 管道结束），别无限重试
        console.log(`出错：${err.errorMessage ?? err.message}，请重试。`);
        return false;
      },
    });
    await mkdir(dirname(SESSION), { recursive: true });
    await writeFile(SESSION, /** @type {string} */ (client.session.save()), { mode: 0o600 });
    console.log('\n登录成功，会话已保存到 .secrets/telegram.session（相当于登录密码，不要发给别人或提交到 git）。');
  }

  const { Api } = await import('telegram');
  const channels = tg.channels ?? [];
  if (channels.length) console.log('\n验证频道访问：');
  for (const { username, name } of channels) {
    try {
      const entity = await client.getEntity(username);
      const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
      const count = /** @type {any} */ (full.fullChat).participantsCount;
      console.log(`  ✓ @${username}「${/** @type {any} */ (entity).title ?? name}」订阅 ${count ?? '?'} 人`);
    } catch (err) {
      console.log(`  ✗ @${username}（${name}）：${err.errorMessage ?? err.message}`);
    }
  }
  console.log('\n完成。之后采集会自动改用 MTProto 读取这些频道。');
}

/** @type {any} */
let client;
main()
  .catch((err) => {
    const msg = err?.errorMessage ?? err?.message ?? String(err);
    console.error(msg === 'AUTH_USER_CANCEL' ? '\n已取消登录。' : `\n登录失败：${msg}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    rl.close();
    await client?.destroy().catch(() => {});
    process.exit(); // GramJS 的后台更新循环会让进程挂着
  });
