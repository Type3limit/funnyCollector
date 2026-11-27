#!/usr/bin/env node
// Telegram 登录向导：生成 .secrets/telegram.session，供采集端用 MTProto 读取频道（含网页预览看不到的频道）。
// 用法：npm run tg:login            手机号 + 验证码登录（需要 my.telegram.org 的 api_id / api_hash）
//       npm run tg:login:desktop    复用本机 Telegram Desktop 的登录：不要验证码，也不用申请 api_id

import { createInterface } from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/collector/sources/telegram-mtproto.js';
import { PasscodeRequiredError, readTdataAccounts } from './lib/tdata.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'config', 'collector.json');
const EXAMPLE = join(ROOT, 'config', 'collector.example.json');
const SESSION = join(ROOT, '.secrets', 'telegram.session');
const FROM_DESKTOP = process.argv.includes('--desktop');
// Telegram Desktop 官方客户端的公开 API 凭据（tdesktop 源码默认值）。新会话由桌面端批准，沿用同一套凭据，
// 在 Telegram「设备」列表里显示为 Telegram Desktop · funnyCollector。
const TDESKTOP_API = { apiId: 2040, apiHash: 'b18441a1ff607e10a989891a5462e627' };
const DC_IPS = { 1: '149.154.175.53', 2: '149.154.167.51', 3: '149.154.175.100', 4: '149.154.167.91', 5: '91.108.56.130' };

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
  console.log(`=== 乐子收集器 · Telegram 登录${FROM_DESKTOP ? '（复用本机 Telegram Desktop）' : ''} ===\n`);
  const config = await loadConfig();
  const tg = (config.sources ??= {}).telegram ??= {};

  if (FROM_DESKTOP) {
    // 登录成功后才把这套凭据写回配置
    tg.apiId = TDESKTOP_API.apiId;
    tg.apiHash = TDESKTOP_API.apiHash;
  } else if (!tg.apiId || !tg.apiHash) {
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
    if (FROM_DESKTOP) {
      await loginViaDesktop(client, socks);
    } else {
      await client.start({
        phoneNumber: () => ask('请输入手机号（带国家区号，如 +8613800138000）：'),
        phoneCode: () => ask('请输入 Telegram 发来的登录验证码（在 Telegram App 的官方通知里，不是短信）：'),
        password: askPassword,
        onError: retryOnError,
      });
    }
    await mkdir(dirname(SESSION), { recursive: true });
    await writeFile(SESSION, /** @type {string} */ (client.session.save()), { mode: 0o600 });
    if (FROM_DESKTOP) await writeFile(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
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

/** @param {string} [hint] */
function askPassword(hint) {
  return ask(`该账号开启了两步验证，请输入密码${hint ? `（提示：${hint}）` : ''}：`, { secret: true });
}

/** @param {any} err */
async function retryOnError(err) {
  if (inputClosed) return true; // 输入已关闭（Ctrl+C / 管道结束），别无限重试
  console.log(`出错：${err.errorMessage ?? err.message}，请重试。`);
  return false;
}

/**
 * 桌面端自己上报的设备信息（近似）：借用桌面端密钥那一次连接也按这个上报，
 * 免得「设备」列表里桌面端那一行被改成 funnyCollector。
 * @param {string} tdataDir
 */
function desktopDevice(tdataDir) {
  let appVersion = 'x64';
  try {
    const exe = join(tdataDir, '..', 'Telegram.exe');
    const version = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
    if (version) appVersion = `${version.replace(/(\.0)+$/, '')} x64`;
  } catch {
    // 读不到版本号就只报架构
  }
  const build = Number(release().split('.')[2] ?? 0);
  return { deviceModel: 'Desktop', systemVersion: build >= 22000 ? 'Windows 11' : 'Windows 10', appVersion };
}

/**
 * 用本机 Telegram Desktop 的登录态批准一个新会话（等同于用手机扫码登录桌面版）：
 * 新会话导出登录令牌 → 桌面端密钥调用 auth.acceptLoginToken 批准 → 新会话领取授权。
 * 桌面端密钥只在内存里用这一次、不落盘；之后采集只用新会话。
 * @param {any} client 尚未登录的新会话
 * @param {string | undefined} socks
 */
async function loginViaDesktop(client, socks) {
  const { Api } = await import('telegram');
  const { StringSession } = await import('telegram/sessions/index.js');
  const { AuthKey } = await import('telegram/crypto/AuthKey.js');
  const tdataDir = process.env.TDATA_DIR || join(process.env.APPDATA ?? '', 'Telegram Desktop', 'tdata');
  let accounts;
  try {
    accounts = readTdataAccounts(tdataDir);
  } catch (err) {
    if (!(err instanceof PasscodeRequiredError)) throw err;
    accounts = readTdataAccounts(tdataDir, await ask('Telegram Desktop 设置了本地密码，请输入：', { secret: true }));
  }
  if (!accounts.length) throw new Error(`${tdataDir} 里没有已登录的账号`);
  let account = accounts[0];
  if (accounts.length > 1) {
    accounts.forEach((a, i) => console.log(`  [${i + 1}] 用户 ID 尾号 ${String(a.userId).slice(-4)}（DC${a.mainDcId}）`));
    account = accounts[Math.max(0, Number(await ask(`桌面端登录了 ${accounts.length} 个账号，用哪个？[1] `)) - 1 || 0)] ?? account;
  }
  console.log(`读到桌面端账号：用户 ID 尾号 ${String(account.userId).slice(-4)}，数据中心 DC${account.mainDcId}`);

  const desktopSession = new StringSession('');
  desktopSession.setDC(account.mainDcId, DC_IPS[account.mainDcId], 80);
  const authKey = new AuthKey();
  await authKey.setKey(account.authKey);
  desktopSession.setAuthKey(authKey);
  const desktop = await createClient({ ...TDESKTOP_API, session: desktopSession.save(), socks, retries: 2, device: desktopDevice(tdataDir) });
  try {
    await desktop.connect();
    const me = await desktop.getMe();
    console.log(`桌面端登录有效：${me.firstName ?? ''}${me.username ? ` @${me.username}` : ''}，正在批准新会话 …`);
    const exported = await client.invoke(new Api.auth.ExportLoginToken({ ...TDESKTOP_API, exceptIds: [] }));
    if (!(exported instanceof Api.auth.LoginToken)) throw new Error(`新会话拿不到登录令牌（${exported.className}）`);
    await desktop.invoke(new Api.auth.AcceptLoginToken({ token: exported.token }));
  } finally {
    await desktop.destroy().catch(() => {});
  }

  try {
    let result;
    for (let i = 0; i < 10; i++) {
      result = await client.invoke(new Api.auth.ExportLoginToken({ ...TDESKTOP_API, exceptIds: [] }));
      if (!(result instanceof Api.auth.LoginToken)) break;
      await sleep(1000); // 批准还没生效
    }
    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(result.dcId);
      result = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
    }
    if (!(result instanceof Api.auth.LoginTokenSuccess)) throw new Error(`新会话没有拿到授权（${result?.className}）`);
  } catch (err) {
    if (err?.errorMessage !== 'SESSION_PASSWORD_NEEDED') throw err;
    await client.signInWithPassword(TDESKTOP_API, { password: askPassword, onError: retryOnError });
  }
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
