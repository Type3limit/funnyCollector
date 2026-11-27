// 管理面板:本地 Web UI(只绑 127.0.0.1),一键安装向导 + 状态看板 + 运维操作。
// 零 npm 依赖,node:http 直写。用法:npm run ui  →  http://127.0.0.1:8877
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, writeFile, rename, stat, readdir } from 'node:fs/promises';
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

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return { exists: false, config: null, error: null };
  try {
    return { exists: true, config: JSON.parse(readFileSync(CONFIG_PATH, 'utf8')), error: null };
  } catch (err) {
    return { exists: true, config: null, error: String(err.message || err) };
  }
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
  if (!current) return incoming;
  for (const path of SECRET_PATHS) {
    let inc = incoming;
    let cur = current;
    for (let i = 0; i < path.length - 1; i++) {
      inc = inc?.[path[i]];
      cur = cur?.[path[i]];
    }
    if (!inc || !cur) continue;
    const key = path[path.length - 1];
    if (typeof inc[key] === 'string' && inc[key].startsWith('__set__')) inc[key] = cur[key];
  }
  return incoming;
}

// ---------- 计划任务查询(Windows) ----------
async function queryTask(name) {
  if (!IS_WIN) return { platform: false };
  try {
    const ps = `$t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue;` +
      `if ($t) { $i = $t | Get-ScheduledTaskInfo;` +
      ` [Console]::OutputEncoding=[Text.Encoding]::UTF8;` +
      ` @{ state = [string]$t.State; lastRun = [string]$i.LastRunTime; nextRun = [string]$i.NextRunTime; lastResult = $i.LastTaskResult } | ConvertTo-Json -Compress }`;
    const { stdout } = await execFileP('pwsh', ['-NoProfile', '-Command', ps], { timeout: 15000 });
    const out = stdout.trim();
    if (!out) return { installed: false };
    return { installed: true, ...JSON.parse(out) };
  } catch {
    return { installed: false };
  }
}

// ---------- 任务/操作执行 ----------
async function runPwsh(args, timeoutMs = 60000) {
  const { stdout, stderr } = await execFileP('pwsh', ['-NoProfile', ...args], { timeout: timeoutMs });
  return (stdout + stderr).trim();
}

const ACTIONS = {
  async 'install-collector-task'() {
    return runPwsh(['-File', join(ROOT, 'scripts', 'install-task.ps1')]);
  },
  async 'uninstall-collector-task'() {
    return runPwsh(['-Command', `Unregister-ScheduledTask -TaskName FunnyCollector -Confirm:$false; 'removed'`]);
  },
  async 'start-collector-task'() {
    return runPwsh(['-Command', `Start-ScheduledTask -TaskName FunnyCollector; 'started'`]);
  },
  async 'install-peer-task'() {
    return runPwsh(['-File', join(ROOT, 'scripts', 'install-peer-task.ps1')]);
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
  async 'npm-install'() {
    const child = spawn('cmd', ['/c', 'npm', 'install', '--no-audit', '--no-fund'], { cwd: ROOT });
    return runJob(child);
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
    job.out += `\n[spawn error] ${err.message}\n`;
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
      } catch { /* 文件可能正在被移动 */ }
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
    // WAL 模式下只读打开,不干扰正在跑的采集进程
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT source, last_run_at, last_ok_at, last_error FROM runs').all();
    const seen = db.prepare('SELECT COUNT(*) AS n FROM seen').get().n;
    db.close();
    return { runs: rows, seenCount: seen };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

function tailLog(lines = 80) {
  try {
    if (!existsSync(LOG_PATH)) return '';
    const text = readFileSync(LOG_PATH, 'utf8');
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
  // token 校验:HEAD 一个必然不存在的媒体,404 = 服务器认 token,401/403 = token 错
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
    if (p === '/api/status' && req.method === 'GET') {
      const { exists, config, error } = loadConfig();
      const [taskCollector, taskPeer, media] = await Promise.all([queryTask('FunnyCollector'), queryTask('FunnyCollectorPeer'), mediaStats()]);
      const deps = {};
      for (const d of ['sharp', 'telegram', 'ws', '@roamhq/wrtc', 'undici']) {
        deps[d] = existsSync(join(ROOT, 'node_modules', d));
      }
      json(res, 200, {
        platform: { os: `${platform()} ${release()}`, isWin: IS_WIN, node: process.version },
        config: { exists, parseError: error, hasToken: !!config?.server?.ingestToken, serverUrl: config?.server?.url || null },
        deps,
        depsReady: Object.values(deps).every(Boolean),
        tasks: { collector: taskCollector, peer: taskPeer },
        telegramSession: existsSync(SESSION_PATH),
        collector: collectorRuns(),
        media,
        logTail: tailLog(60),
      });
      return;
    }
    if (p === '/api/config' && req.method === 'GET') {
      const { exists, config, error } = loadConfig();
      if (!exists) {
        const example = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8'));
        json(res, 200, { exists: false, config: redact(example), fromExample: true });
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
      // 基本结构校验
      if (!merged.server?.url) return json(res, 400, { error: 'server.url 不能为空' });
      if (!merged.sources || typeof merged.sources !== 'object') return json(res, 400, { error: 'sources 缺失' });
      const tmp = CONFIG_PATH + '.tmp';
      await writeFile(tmp, JSON.stringify(merged, null, 2) + '\n');
      await rename(tmp, CONFIG_PATH);
      json(res, 200, { ok: true });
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
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: String(err.stack || err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[manager] 乐子收集器管理面板: http://127.0.0.1:${PORT}`);
});
