// 管理面板:本地 Web UI(只绑 127.0.0.1),一键安装向导 + 状态看板 + 运维操作。
// 零 npm 依赖,node:http 直写。用法:npm run ui  →  http://127.0.0.1:8877
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { writeFile, rename, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform, release } from 'node:os';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = join(ROOT, 'config', 'collector.json');
const EXAMPLE_PATH = join(ROOT, 'config', 'collector.example.json');
const DATA_DIR = join(ROOT, 'data');
const LOG_PATH = join(DATA_DIR, 'collector.log');
const PEER_LOG_PATH = join(DATA_DIR, 'peer.log');
const SESSION_PATH = join(ROOT, '.secrets', 'telegram.session');
const PORT = Number(process.env.MANAGER_PORT || 8877);
const IS_WIN = platform() === 'win32';

// ---------- 小工具 ----------
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};
const readBody = (req, max = 2 * 1024 * 1024) =>
  new Promise((res, rej) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > max) return rej(new Error('body too large'));
      chunks.push(c);
    });
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });

function loadExample() {
  return JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8'));
}

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return { exists: false, config: null, error: null };
  try {
    return { exists: true, config: JSON.parse(readFileSync(CONFIG_PATH, 'utf8')), error: null };
  } catch (err) {
    return { exists: true, config: null, error: String(err.message || err) };
  }
}

async function saveConfigAtomic(cfg) {
  const tmp = CONFIG_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n');
  await rename(tmp, CONFIG_PATH);
}

/** 配置里敏感字段打码:只回显长度和前 4 位,编辑时留空 = 不变。 */
const SECRET_PATHS = [
  ['server', 'ingestToken'],
  ['llm', 'apiKey'],
  ['sources', 'telegram', 'apiHash'],
  ['sources', 'hotlist', 'weiboCookie'],
  ['sources', 'tieba', 'bduss'],
  ['sources', 'x', 'authToken'],
  ['sources', 'x', 'ct0'],
];

function redact(cfg) {
  const copy = structuredClone(cfg);
  for (const path of SECRET_PATHS) {
    let obj = copy;
    for (let i = 0; i < path.length - 1; i++) obj = obj?.[path[i]];
    if (!obj) continue;
    const key = path[path.length - 1];
    const v = obj[key];
    if (typeof v === 'string' && v) obj[key] = `__set__${v.slice(0, 4)}…(${v.length}字符)`;
  }
  return copy;
}

function applySecrets(incoming, current) {
  for (const path of SECRET_PATHS) {
    let inc = incoming;
    let cur = current;
    for (let i = 0; i < path.length - 1; i++) {
      inc = inc?.[path[i]];
      cur = cur?.[path[i]];
    }
    if (!inc) continue;
    const key = path[path.length - 1];
    if (typeof inc[key] === 'string' && inc[key].startsWith('__set__')) {
      const oldVal = cur?.[key];
      inc[key] = typeof oldVal === 'string' && oldVal ? oldVal : '';
    }
  }
  return incoming;
}

/** 从整段 Cookie 字符串中提取指定键值；若用户粘贴的本来就是纯值则原样返回。 */
export function extractCookieValue(raw, key) {
  const s = String(raw ?? '').trim().replace(/^cookie:\s*/i, '');
  if (!s) return '';
  if (!s.includes('=') && !s.includes(';')) return s;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|[;\\s])${escaped}=([^;\\r\\n]+)`).exec(s);
  return m ? m[1].trim() : '';
}

function hasTelegramDesktop() {
  if (!IS_WIN) return false;
  const appData = process.env.APPDATA;
  if (!appData) return false;
  return existsSync(join(appData, 'Telegram Desktop', 'tdata'));
}

// ---------- PowerShell 定位（兼容 Win10/11 无 pwsh 环境） ----------
let psExePromise = null;
async function resolvePs() {
  if (!IS_WIN) return 'pwsh';
  if (!psExePromise) {
    psExePromise = (async () => {
      for (const candidate of ['pwsh', 'powershell.exe']) {
        try {
          await execFileP(candidate, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { timeout: 5000 });
          return candidate;
        } catch {}
      }
      return 'powershell.exe';
    })();
  }
  return psExePromise;
}

// ---------- 计划任务查询(Windows) ----------
async function queryTask(name) {
  if (!IS_WIN) return { platform: false };
  try {
    const psExe = await resolvePs();
    const ps = `$t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue;` +
      `if ($t) { $i = $t | Get-ScheduledTaskInfo;` +
      ` [Console]::OutputEncoding=[Text.Encoding]::UTF8;` +
      ` @{ state = [string]$t.State; lastRun = [string]$i.LastRunTime; nextRun = [string]$i.NextRunTime; lastResult = $i.LastTaskResult } | ConvertTo-Json -Compress }`;
    const { stdout } = await execFileP(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 15000 });
    const out = stdout.trim();
    if (!out) return { installed: false };
    return { installed: true, ...JSON.parse(out) };
  } catch {
    return { installed: false };
  }
}

// ---------- ffmpeg 可用性探测 ----------
async function probeFfmpeg() {
  const localBin = join(ROOT, 'bin', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg');
  if (existsSync(localBin)) return { available: true, source: 'bundled' };
  try {
    await execFileP('ffmpeg', ['-version'], { timeout: 4000, windowsHide: true });
    return { available: true, source: 'path' };
  } catch {
    return { available: false, source: null };
  }
}

// ---------- 本机代理 & LLM 自动探测 ----------
function testTcp(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function readWindowsSystemProxy() {
  if (!IS_WIN) return null;
  try {
    const { stdout } = await execFileP(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2000, windowsHide: true },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout);
    if (!enabled) return null;
    const m = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(stdout);
    if (!m) return null;
    const raw = m[1];
    // 可能格式: 127.0.0.1:7890 或 http=127.0.0.1:7890;https=...;socks=127.0.0.1:7891
    const pick = raw.includes('=') ? (/https?=([^;]+)/i.exec(raw)?.[1] || /socks=([^;]+)/i.exec(raw)?.[1]) : raw;
    if (!pick) return null;
    const u = new URL(pick.includes('://') ? pick : `http://${pick}`);
    return { host: u.hostname, port: Number(u.port || 80), source: '系统代理' };
  } catch {
    return null;
  }
}

async function detectProxy(cfg) {
  const candidates = [];
  const seen = new Set();
  const add = (host, port, source) => {
    if (!host || !port) return;
    const k = `${host}:${port}`;
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push({ host, port: Number(port), source });
  };
  try {
    if (cfg?.proxy?.http) {
      const u = new URL(cfg.proxy.http);
      add(u.hostname, u.port || 80, '当前配置');
    }
  } catch {}
  const sys = await readWindowsSystemProxy();
  if (sys) add(sys.host, sys.port, sys.source);
  for (const [port, label] of [[7890, 'Clash 默认'], [7897, 'Clash Verge'], [10809, 'v2rayN'], [10808, 'v2rayN SOCKS'], [1080, '本地代理']]) {
    add('127.0.0.1', port, label);
  }
  const results = await Promise.all(candidates.map(async (c) => ({ ...c, ok: await testTcp(c.host, c.port) })));
  const hit = results.find((r) => r.ok);
  if (!hit) return { found: false, http: null, socks: null, source: null };
  return {
    found: true,
    http: `http://${hit.host}:${hit.port}`,
    socks: `socks5://${hit.host}:${hit.port}`,
    source: hit.source,
  };
}

async function detectLlm(cfg) {
  const candidates = [];
  const seen = new Set();
  const add = (base, source) => {
    const clean = String(base || '').replace(/\/+$/, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ base, source });
  };
  if (cfg?.llm?.baseUrl) add(cfg.llm.baseUrl, '当前配置');
  add('http://127.0.0.1:3425/v1', '本机网关 3425');
  add('http://127.0.0.1:11434/v1', 'Ollama 11434');
  add('http://127.0.0.1:1234/v1', 'LM Studio 1234');

  for (const c of candidates) {
    try {
      const headers = cfg?.llm?.apiKey && c.base === String(cfg.llm.baseUrl || '').replace(/\/+$/, '')
        ? { authorization: `Bearer ${cfg.llm.apiKey}` }
        : {};
      const res = await fetch(`${c.base}/models`, { headers, signal: AbortSignal.timeout(2500) });
      if (!res.ok) continue;
      const body = await res.json().catch(() => null);
      const models = Array.isArray(body?.data) ? body.data.map((m) => m.id).filter(Boolean).slice(0, 12) : [];
      const curModel = cfg?.llm?.model;
      const model = curModel && (!models.length || models.includes(curModel)) ? curModel : (models[0] || curModel || '');
      return { found: true, baseUrl: c.base, model, models, source: c.source };
    } catch {}
  }
  return { found: false, baseUrl: null, model: null, models: [], source: null };
}

async function autoDetect(cfg) {
  const effectiveCfg = cfg || loadExample();
  const [proxy, llm, server] = await Promise.all([
    detectProxy(effectiveCfg),
    detectLlm(effectiveCfg),
    effectiveCfg?.server?.url ? probeServer(effectiveCfg) : Promise.resolve(null),
  ]);
  return {
    proxy,
    llm,
    hasTelegramDesktop: hasTelegramDesktop(),
    server,
  };
}

// ---------- 任务/操作执行 ----------
async function runPwsh(args, timeoutMs = 60000) {
  const psExe = await resolvePs();
  const { stdout, stderr } = await execFileP(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { timeout: timeoutMs });
  return (stdout + stderr).trim();
}

const ACTIONS = {
  async 'install-collector-task'() {
    return runPwsh(['-File', join(ROOT, 'scripts', 'install-task.ps1'), '-NodePath', process.execPath]);
  },
  async 'uninstall-collector-task'() {
    return runPwsh(['-Command', `Unregister-ScheduledTask -TaskName FunnyCollector -Confirm:$false; 'removed'`]);
  },
  async 'start-collector-task'() {
    return runPwsh(['-Command', `Start-ScheduledTask -TaskName FunnyCollector; 'started'`]);
  },
  async 'install-peer-task'() {
    return runPwsh(['-File', join(ROOT, 'scripts', 'install-peer-task.ps1'), '-NodePath', process.execPath]);
  },
  async 'uninstall-peer-task'() {
    return runPwsh(['-Command', `Unregister-ScheduledTask -TaskName FunnyCollectorPeer -Confirm:$false; 'removed'`]);
  },
  async 'start-peer-task'() {
    return runPwsh(['-Command', `Start-ScheduledTask -TaskName FunnyCollectorPeer; 'started'`]);
  },
  async 'stop-peer-task'() {
    return runPwsh(['-Command', `Stop-ScheduledTask -TaskName FunnyCollectorPeer -ErrorAction SilentlyContinue; 'stopped'`]);
  },
  async 'restart-peer-task'() {
    await ACTIONS['stop-peer-task']().catch(() => {});
    return ACTIONS['start-peer-task']();
  },
  async 'open-data-dir'() {
    if (IS_WIN) spawn('explorer.exe', [DATA_DIR], { detached: true, stdio: 'ignore' }).unref();
    return 'ok';
  },
};

// ---------- 任务进程(流式输出,支持交互输入) ----------
const jobs = new Map();
let jobSeq = 0;

function runJob(child, meta = {}) {
  const id = String(++jobSeq);
  const job = { id, child, out: '', status: 'running', startedAt: Date.now(), ...meta };
  jobs.set(id, job);
  const append = (buf) => {
    job.out += buf.toString('utf8');
    if (job.out.length > 200_000) job.out = job.out.slice(-150_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.on('exit', (code) => {
    job.status = code === 0 ? 'ok' : 'failed';
    job.exitCode = code;
    job.endedAt = Date.now();
  });
  child.on('error', (err) => {
    job.status = 'failed';
    job.out += `\n[spawn error] ${err.message}${job.kind === 'npm-install' ? '（未检测到系统 npm；一键运行包已预装全部依赖，无需再次安装）' : ''}\n`;
    job.endedAt = Date.now();
  });
  return job;
}

function startKind(kind, params = {}) {
  if (kind === 'collect') {
    const args = [join(ROOT, 'src', 'collector', 'run.js')];
    if (params.force !== false) args.push('--force');
    if (params.source) args.push(`--source=${params.source}`);
    if (params.dryRun) args.push('--dry-run');
    if (params.limit) args.push(`--limit=${params.limit}`);
    return runJob(spawn(process.execPath, args, { cwd: ROOT }), { kind, label: `采集 ${params.source || '全部'}${params.dryRun ? '(试运行)' : ''}` });
  }
  if (kind === 'npm-install') {
    const cmd = IS_WIN ? spawn('cmd', ['/c', 'npm', 'install', '--no-audit', '--no-fund'], { cwd: ROOT }) : spawn('npm', ['install', '--no-audit', '--no-fund'], { cwd: ROOT });
    return runJob(cmd, { kind, label: 'npm install' });
  }
  if (kind === 'tg-login') {
    const args = [join(ROOT, 'scripts', 'tg-login.js')];
    if (params.desktop) args.push('--desktop');
    return runJob(spawn(process.execPath, args, { cwd: ROOT }), { kind, label: params.desktop ? 'Telegram 登录(复用桌面端)' : 'Telegram 登录(手机号)', interactive: true });
  }
  throw new Error(`unknown job kind: ${kind}`);
}

// ---------- 状态采集 ----------
async function mediaStats() {
  try {
    const dir = join(DATA_DIR, 'media');
    const files = await readdir(dir);
    let bytes = 0;
    let big = 0;
    for (const f of files) {
      try {
        const s = statSync(join(dir, f));
        bytes += s.size;
        if (s.size > 1500 * 1024) big++;
      } catch {}
    }
    return { files: files.length, bytes, bigFiles: big };
  } catch {
    return { files: 0, bytes: 0, bigFiles: 0 };
  }
}

function collectorRuns() {
  try {
    const dbPath = join(DATA_DIR, 'collector.db');
    if (!existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT source, last_run_at, last_ok_at, last_error FROM runs').all();
    const seen = db.prepare('SELECT COUNT(*) AS n FROM seen').get().n;
    db.close();
    return { runs: rows, seenCount: seen };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

function tailFile(file, lines = 80) {
  try {
    if (!existsSync(file)) return '';
    const text = readFileSync(file, 'utf8');
    return text.split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

async function probeServer(cfg) {
  const url = String(cfg?.server?.url || '').replace(/\/+$/, '');
  if (!url) return { ok: false, error: '未配置 server.url' };
  const out = { url };
  try {
    const t0 = Date.now();
    const res = await fetch(`${url}/api/rtc/ice`, { signal: AbortSignal.timeout(10000) });
    out.iceMs = Date.now() - t0;
    if (res.ok) {
      const ice = await res.json();
      out.peerOnline = !!ice.peerOnline;
      out.stun = ice.iceServers?.[0]?.urls;
    } else {
      out.iceError = `HTTP ${res.status}`;
    }
  } catch (err) {
    out.iceError = String(err.cause?.code || err.message || err);
  }
  if (cfg?.server?.ingestToken) {
    try {
      const probe = await fetch(`${url}/api/ingest/media/${'0'.repeat(40)}.webp`, {
        method: 'HEAD',
        headers: { authorization: `Bearer ${cfg.server.ingestToken}` },
        signal: AbortSignal.timeout(10000),
      });
      out.tokenOk = probe.status === 404 ? true : probe.status === 401 || probe.status === 403 ? false : null;
      out.tokenStatus = probe.status;
    } catch (err) {
      out.tokenError = String(err.message || err);
    }
  }
  return out;
}

async function probeLlm(cfg) {
  const base = String(cfg?.llm?.baseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: '未配置 llm.baseUrl' };
  try {
    const t0 = Date.now();
    const res = await fetch(`${base}/models`, {
      headers: cfg.llm.apiKey ? { authorization: `Bearer ${cfg.llm.apiKey}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    const ms = Date.now() - t0;
    let models;
    if (res.ok) {
      const body = await res.json().catch(() => null);
      models = body?.data?.slice(0, 5).map((m) => m.id);
    }
    return { ok: res.ok, status: res.status, ms, models };
  } catch (err) {
    return { ok: false, error: String(err.cause?.code || err.message || err) };
  }
}

async function probeProxy(cfg) {
  const proxyUrl = cfg?.proxy?.http;
  if (!proxyUrl) return { ok: false, error: '未配置 proxy.http' };
  try {
    const { ProxyAgent } = await import('undici');
    const t0 = Date.now();
    const res = await fetch('https://api.ipify.org?format=json', {
      dispatcher: new ProxyAgent(proxyUrl),
      signal: AbortSignal.timeout(12000),
    });
    const ms = Date.now() - t0;
    const body = await res.json();
    return { ok: res.ok, ms, egressIp: body.ip };
  } catch (err) {
    return { ok: false, error: String(err.cause?.code || err.message || err) };
  }
}

const SOURCE_PATCH_FIELDS = {
  jandan: ['boards', 'maxPerBoard', 'hotComments'],
  bilibili: ['rankings', 'popular', 'maxPerRanking', 'hotComments'],
  tieba: ['forums'],
  hupu: ['topics', 'pages', 'hotComments'],
  douban: ['groups', 'maxPerGroup'],
  hotlist: ['providers', 'minFunny'],
  telegram: ['channels', 'maxPostsPerRun'],
  lemmy: ['communities', 'instance', 'maxPerCommunity'],
  x: ['queries', 'users'],
};

function sourceHasAuth(name, src) {
  if (!src) return false;
  if (name === 'telegram') return existsSync(SESSION_PATH);
  if (name === 'x') return Boolean(src.authToken && src.ct0);
  if (name === 'hotlist') return Boolean(src.weiboCookie);
  if (name === 'tieba') return Boolean(src.bduss);
  return true;
}

// ---------- HTTP ----------
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(join(ROOT, 'web', 'manager.html')));
      return;
    }
    if (p === '/icon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      res.end(readFileSync(join(ROOT, 'web', 'icon.svg')));
      return;
    }
    if (p === '/api/status' && req.method === 'GET') {
      const { exists, config, error } = loadConfig();
      const [taskCollector, taskPeer, media, ffmpeg] = await Promise.all([
        queryTask('FunnyCollector'),
        queryTask('FunnyCollectorPeer'),
        mediaStats(),
        probeFfmpeg(),
      ]);
      const deps = {};
      for (const d of ['sharp', 'telegram', 'ws', '@roamhq/wrtc', 'undici']) {
        deps[d] = existsSync(join(ROOT, 'node_modules', d));
      }
      const tokenVal = String(config?.server?.ingestToken || '').trim();
      const hasToken = Boolean(tokenVal && !tokenVal.startsWith('填服务端') && !tokenVal.startsWith('__set__'));
      json(res, 200, {
        platform: { os: `${platform()} ${release()}`, isWin: IS_WIN, node: process.version },
        bundledNode: existsSync(join(ROOT, 'node.exe')),
        hasTelegramDesktop: hasTelegramDesktop(),
        config: { exists, parseError: error, hasToken, serverUrl: config?.server?.url || null },
        deps,
        depsReady: Object.values(deps).every(Boolean),
        ffmpeg,
        tasks: { collector: taskCollector, peer: taskPeer },
        telegramSession: existsSync(SESSION_PATH),
        collector: collectorRuns(),
        media,
        logTail: tailFile(LOG_PATH, 60),
        peerLogTail: tailFile(PEER_LOG_PATH, 60),
      });
      return;
    }
    if (p === '/api/config' && req.method === 'GET') {
      const { exists, config, error } = loadConfig();
      if (!exists) {
        json(res, 200, { exists: false, config: loadExample(), fromExample: true });
      } else if (!config) {
        json(res, 200, { exists: true, parseError: error, config: null });
      } else {
        json(res, 200, { exists: true, config: redact(config) });
      }
      return;
    }
    if (p === '/api/config' && req.method === 'PUT') {
      const body = await readBody(req);
      const incoming = JSON.parse(body);
      const { config: current } = loadConfig();
      const merged = applySecrets(incoming, current);
      if (!merged.server?.url) return json(res, 400, { error: 'server.url 不能为空' });
      if (!merged.sources || typeof merged.sources !== 'object') return json(res, 400, { error: 'sources 缺失' });
      await saveConfigAtomic(merged);
      json(res, 200, { ok: true });
      return;
    }
    if (p === '/api/source' && req.method === 'PATCH') {
      const body = JSON.parse(await readBody(req));
      const name = String(body?.source || '').trim();
      if (!name) return json(res, 400, { error: '缺少 source' });
      const { config: current } = loadConfig();
      const cfg = current ? structuredClone(current) : loadExample();
      cfg.sources ??= {};
      const src = (cfg.sources[name] ??= {});
      if (typeof body.enabled === 'boolean') src.enabled = body.enabled;
      if (typeof body.proxy === 'boolean') src.proxy = body.proxy;
      if (body.intervalMin !== undefined) {
        const iv = Math.max(1, Math.round(Number(body.intervalMin) || 5));
        src.intervalMin = iv;
      }
      if (body.patch && typeof body.patch === 'object') {
        for (const k of SOURCE_PATCH_FIELDS[name] || []) {
          if (body.patch[k] !== undefined) src[k] = body.patch[k];
        }
      }

      if (name === 'x') {
        if (typeof body.cookie === 'string' && body.cookie.trim()) {
          const at = extractCookieValue(body.cookie, 'auth_token');
          const ct0 = extractCookieValue(body.cookie, 'ct0');
          if (!at || !ct0) return json(res, 400, { error: 'Cookie 里没找到 auth_token 或 ct0，请确认登录后复制完整 Cookie' });
          src.authToken = at;
          src.ct0 = ct0;
        } else {
          if (typeof body.authToken === 'string' && !body.authToken.startsWith('__set__')) {
            src.authToken = extractCookieValue(body.authToken, 'auth_token');
          }
          if (typeof body.ct0 === 'string' && !body.ct0.startsWith('__set__')) {
            src.ct0 = extractCookieValue(body.ct0, 'ct0');
          }
        }
      } else if (name === 'tieba') {
        const raw = typeof body.cookie === 'string' ? body.cookie : body.bduss;
        if (typeof raw === 'string' && !raw.startsWith('__set__')) {
          src.bduss = extractCookieValue(raw, 'BDUSS');
        }
      } else if (name === 'hotlist') {
        const raw = typeof body.cookie === 'string' ? body.cookie : body.weiboCookie;
        if (typeof raw === 'string' && !raw.startsWith('__set__')) {
          src.weiboCookie = raw.trim().replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, ' ');
        }
      }

      await saveConfigAtomic(cfg);
      const redactedSrc = redact({ sources: { [name]: src } }).sources[name];
      json(res, 200, { ok: true, source: name, enabled: !!src.enabled, hasAuth: sourceHasAuth(name, src), sourceConfig: redactedSrc });
      return;
    }
    if (p === '/api/order' && req.method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      if (!Array.isArray(body?.order) || !body.order.every((s) => typeof s === 'string')) {
        return json(res, 400, { error: '需要 {order: string[]}' });
      }
      const { config: current } = loadConfig();
      const cfg = current ? structuredClone(current) : loadExample();
      cfg.ui = { ...(cfg.ui || {}), sourceOrder: body.order };
      await saveConfigAtomic(cfg);
      json(res, 200, { ok: true, order: body.order });
      return;
    }
    if (p === '/api/auto-detect' && req.method === 'POST') {
      const { config } = loadConfig();
      json(res, 200, await autoDetect(config));
      return;
    }
    if (p === '/api/one-click-setup' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const { config: current } = loadConfig();
      const cfg = current ? structuredClone(current) : loadExample();
      const steps = [];

      const detect = await autoDetect(cfg);
      // 1. 代理自动填入
      if (detect.proxy.found) {
        let curOk = false;
        try {
          if (cfg.proxy?.http) {
            const u = new URL(cfg.proxy.http);
            curOk = await testTcp(u.hostname, Number(u.port || 80));
          }
        } catch {}
        if (!curOk) {
          cfg.proxy = { http: detect.proxy.http, socks: detect.proxy.socks };
        }
        steps.push({ name: '代理探测', ok: true, detail: `${cfg.proxy.http}（${detect.proxy.source}）` });
      } else {
        // 没有本机代理时默认关闭强依赖代理的境外源，保证开箱即用不报错
        if (cfg.sources?.lemmy) cfg.sources.lemmy.enabled = false;
        if (cfg.sources?.x) cfg.sources.x.enabled = false;
        steps.push({ name: '代理探测', ok: true, detail: '未检测到本机代理，已自动跳过境外代理源，国内 6 个源正常可用' });
      }

      // 2. LLM 自动填入
      if (detect.llm.found) {
        cfg.llm ??= {};
        cfg.llm.baseUrl = detect.llm.baseUrl;
        if (detect.llm.model) cfg.llm.model = detect.llm.model;
        steps.push({ name: '大模型网关', ok: true, detail: `${cfg.llm.baseUrl}（模型 ${cfg.llm.model || '默认'}）` });
      } else {
        steps.push({ name: '大模型网关', ok: false, detail: '未检测到本地 LLM（127.0.0.1:3425），请确认网关已启动' });
      }

      // 3. 保存配置
      cfg.server ??= {};
      if (typeof body.serverUrl === 'string' && body.serverUrl.trim()) cfg.server.url = body.serverUrl.trim().replace(/\/+$/, '');
      if (typeof body.ingestToken === 'string' && body.ingestToken.trim() && !body.ingestToken.startsWith('__set__')) {
        cfg.server.ingestToken = body.ingestToken.trim();
      }
      const tokenVal = String(cfg.server.ingestToken || '').trim();
      if (!tokenVal || tokenVal.startsWith('填服务端')) {
        return json(res, 400, { error: '请先填写正确的访问密钥（ingestToken）', steps, detect });
      }
      await saveConfigAtomic(cfg);
      steps.push({ name: '保存配置', ok: true, detail: 'config/collector.json 已保存' });

      // 4. 服务器与 Token 验证
      const serverProbe = await probeServer(cfg);
      const tokenOk = serverProbe.tokenOk === true;
      steps.push({
        name: '服务器校验',
        ok: tokenOk,
        detail: tokenOk
          ? `连接正常（${serverProbe.iceMs}ms），密钥验证通过`
          : serverProbe.tokenOk === false
            ? '密钥（ingestToken）不正确，请核对服务端 .env'
            : `连接异常：${serverProbe.tokenError || serverProbe.iceError || 'HTTP ' + serverProbe.tokenStatus}`,
      });

      // 5. 安装并启动 Windows 计划任务
      if (IS_WIN) {
        try {
          const tCol = await queryTask('FunnyCollector');
          if (!tCol.installed) await ACTIONS['install-collector-task']();
          steps.push({ name: '定时采集任务', ok: true, detail: '每 5 分钟后台自动采集已开启' });
        } catch (err) {
          steps.push({ name: '定时采集任务', ok: false, detail: err.message });
        }
        try {
          const tPeer = await queryTask('FunnyCollectorPeer');
          if (!tPeer.installed) await ACTIONS['install-peer-task']();
          if (tPeer.state !== 'Running') await ACTIONS['start-peer-task']();
          steps.push({ name: 'P2P 大文件共享', ok: true, detail: '后台服务已安装并启动' });
        } catch (err) {
          steps.push({ name: 'P2P 大文件共享', ok: false, detail: err.message });
        }
      }

      // 6. 触发首次小批量采集
      let jobId = null;
      if (tokenOk && detect.llm.found && body.autoCollect !== false) {
        const job = startKind('collect', { force: true, limit: 10 });
        jobId = job.id;
        steps.push({ name: '首次采集', ok: true, detail: '已开始抓取首批内容（每源最多 10 条）' });
      }

      json(res, 200, { ok: true, steps, detect, server: serverProbe, jobId });
      return;
    }
    if (p === '/api/check' && req.method === 'POST') {
      const { target } = JSON.parse(await readBody(req));
      const { config } = loadConfig();
      const fn = { server: probeServer, llm: probeLlm, proxy: probeProxy }[target];
      if (!fn) return json(res, 400, { error: 'unknown target' });
      json(res, 200, await fn(config));
      return;
    }
    if (p === '/api/action' && req.method === 'POST') {
      const { name } = JSON.parse(await readBody(req));
      const fn = ACTIONS[name];
      if (!fn) return json(res, 400, { error: `unknown action: ${name}` });
      if (!IS_WIN && name.includes('task')) return json(res, 400, { error: '计划任务仅支持 Windows' });
      try {
        const output = await fn();
        json(res, 200, { ok: true, output: typeof output === 'string' ? output : '(done)' });
      } catch (err) {
        json(res, 200, { ok: false, output: String(err.stdout || '') + String(err.stderr || '') + err.message });
      }
      return;
    }
    if (p === '/api/jobs' && req.method === 'POST') {
      const { kind, ...params } = JSON.parse(await readBody(req));
      try {
        const job = startKind(kind, params);
        json(res, 200, { id: job.id, label: job.label });
      } catch (err) {
        json(res, 400, { error: String(err.message || err) });
      }
      return;
    }
    if (p.startsWith('/api/jobs/') && req.method === 'GET') {
      const parts = p.split('/');
      const job = jobs.get(parts[3]);
      if (!job) return json(res, 404, { error: 'no such job' });
      const offset = Number(u.searchParams.get('offset') || 0);
      json(res, 200, {
        id: job.id,
        label: job.label,
        status: job.status,
        interactive: !!job.interactive,
        out: job.out.slice(offset),
        offset: job.out.length,
        exitCode: job.exitCode,
      });
      return;
    }
    if (p.startsWith('/api/jobs/') && p.endsWith('/input') && req.method === 'POST') {
      const job = jobs.get(p.split('/')[3]);
      if (!job || job.status !== 'running') return json(res, 400, { error: 'job not running' });
      const { text } = JSON.parse(await readBody(req));
      job.child.stdin.write(String(text) + '\n');
      json(res, 200, { ok: true });
      return;
    }
    if (p === '/api/shutdown' && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      }, 100).unref();
      return;
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: String(err.stack || err) });
  }
});

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`[manager] 端口 ${PORT} 已被占用（管理面板可能已在运行，可设置 MANAGER_PORT 换端口）`);
  } else {
    console.error('[manager] 启动失败:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[manager] 乐子收集器管理面板: http://127.0.0.1:${PORT}`);
});
