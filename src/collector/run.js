// 采集入口（一次性运行，由计划任务每 15 分钟触发）：
//   node src/collector/run.js [--dry-run] [--source=<name>] [--force] [--limit=<n>]
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { postId, SOURCES, validatePost } from '../shared/post.js';
import { dedupeText, isDuplicate, textHash } from './dedupe.js';
import { engagementPercentile, rawEngagement } from './engagement.js';
import { NeedsLoginError } from './errors.js';
import { createFetch } from './http.js';
import { createJudge } from './llm.js';
import { createMediaProcessor } from './media.js';
import { createPusher } from './push.js';
import { openState } from './state.js';

export const ROOT = resolve(import.meta.dirname, '../..');
const DATA = join(ROOT, 'data');
const LOCK_STALE_MS = 2 * 3600_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const MEDIA_CACHE_MS = 3 * 24 * 3600_000;
const MEDIA_CONCURRENCY = 3;

/** @param {string[]} argv */
export function parseArgs(argv) {
  const args = { dryRun: false, force: false, source: /** @type {string|null} */ (null), limit: 40 };
  for (const a of argv) {
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a.startsWith('--source=')) args.source = a.slice(9);
    else if (a.startsWith('--limit=')) args.limit = Math.max(1, Number.parseInt(a.slice(8), 10) || 40);
    else throw new Error(`未知参数: ${a}`);
  }
  return args;
}

/** stdout + data/collector.log（超过 5 MB 轮转为 .1） @param {string} file */
function createLogger(file) {
  try {
    if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
  } catch {}
  return (scope) =>
    (...args) => {
      const ts = new Date().toLocaleString('sv-SE', { hour12: false });
      const msg = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : inspect(a, { depth: 3 }))).join(' ');
      const line = `${ts} [${scope}] ${msg}`;
      console.log(line);
      try {
        appendFileSync(file, `${line}\n`);
      } catch {}
    };
}

/** @param {string} path @returns {boolean} */
function acquireLock(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age = 0;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (age < LOCK_STALE_MS) return false;
      unlinkSync(path);
    }
  }
  return false;
}

/** @template T, R @param {T[]} list @param {number} n @param {(x: T) => Promise<R>} fn @returns {Promise<R[]>} */
async function mapPool(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker));
  return out;
}

/** 删掉 3 天前的本地媒体缓存 @param {string} dir */
function pruneMediaCache(dir) {
  if (!existsSync(dir)) return;
  const cutoff = Date.now() - MEDIA_CACHE_MS;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
    } catch {}
  }
}

const excerpt = (it) => [...(it.title || it.text || '')].slice(0, 40).join('');

/**
 * 一个源的完整流程（契约 1–8 步）。
 * @returns {Promise<{fetched: number, new: number, dup: number, dropped: number, pushed: number, failed: number}>}
 */
async function runSource(name, mod, ctx, deps) {
  const { state, media, judge, pusher, args, log, dryOut } = deps;
  const cfg = ctx.config;
  const s = { fetched: 0, new: 0, dup: 0, dropped: 0, pushed: 0, failed: 0 };
  const raw = await mod.collect(ctx);
  s.fetched = raw.length;

  // 1. 已见 id
  const ids = new Set();
  let fresh = [];
  for (const item of raw) {
    const id = postId(name, item.sourceId);
    if (ids.has(id) || state.isSeen(id)) continue;
    ids.add(id);
    fresh.push({ id, item });
  }
  s.new = fresh.length;
  // 2. 限量
  fresh = fresh.slice(0, args.limit);
  if (!fresh.length) return s;

  // 3. 媒体
  const processed = await mapPool(fresh, MEDIA_CONCURRENCY, async (e) => {
    if (e.item.textOnly || !e.item.media?.length) return { ...e, pm: { media: [], files: [], imageHashes: [], llmImages: [], failed: 0 } };
    const pm = await media.processItem(e.item, ctx.fetch);
    return { ...e, pm };
  });

  const markSeen = [];
  /** 判定完的（含低分丢弃）需要记录哈希 / 互动 */
  const remember = [];
  // 4. 去重（含批内）
  const knownImages = state.recentImageHashes();
  const batchText = new Set();
  const known = { imageHashes: knownImages, hasText: (h) => batchText.has(h) || state.hasTextHash(h) };
  const candidates = [];
  for (const e of processed) {
    if (e.item.media?.length && !e.pm.media.length && !e.item.text && !e.item.title) {
      s.failed++;
      log(`媒体全部失败，下次重试: ${e.item.url}`);
      continue;
    }
    const th = textHash(dedupeText(e.item));
    const dup = isDuplicate({ imageHashes: e.pm.imageHashes, textHash: th }, known);
    if (dup) {
      s.dup++;
      markSeen.push(e.id);
      log(`重复(${dup === 'image' ? '图片' : '文本'}): ${e.item.url} ${excerpt(e.item)}`);
      continue;
    }
    knownImages.push(...e.pm.imageHashes);
    if (th) batchText.add(th);
    candidates.push({ ...e, textHash: th });
  }

  // 5. 互动分位
  const histCache = new Map();
  for (const e of candidates) {
    const ch = `${name}/${e.item.channel}`;
    if (!histCache.has(ch)) histCache.set(ch, state.engagementHistory(ch));
    e.raw = rawEngagement(e.item);
    e.engagement = Math.round(engagementPercentile(e.raw, histCache.get(ch)) * 1000) / 1000;
    e.channelKey = ch;
  }

  // 6. LLM 判定
  const titled = candidates.filter((e) => e.item.textOnly);
  const rich = candidates.filter((e) => !e.item.textOnly);
  const withSource = (it) => ({ ...it, source: name });
  const titleResults = titled.length ? await judge.judgeTitles(titled.map((e) => withSource(e.item))) : [];
  titled.forEach((e, i) => (e.ai = titleResults[i]));
  await Promise.all(
    rich.map(async (e) => {
      try {
        e.ai = await judge.judge(withSource({ ...e.item, media: e.pm.media.length ? e.item.media : [] }), e.pm.llmImages);
      } catch (err) {
        log(`判定失败 ${e.item.url}: ${err.message}`);
        e.ai = null;
      }
    }),
  );

  const now = Date.now();
  const entries = [];
  for (const e of candidates) {
    if (!e.ai) {
      s.failed++;
      continue;
    }
    if (cfg.minFunny !== undefined && e.ai.funny < cfg.minFunny) {
      s.dropped++;
      markSeen.push(e.id);
      remember.push(e);
      dryOut?.dropped.push({ id: e.id, channel: e.item.channel, excerpt: excerpt(e.item), reason: `funny ${e.ai.funny} < ${cfg.minFunny}`, ai: e.ai });
      continue;
    }
    const it = e.item;
    /** @type {import('../shared/post.js').Post} */
    const post = {
      id: e.id,
      source: name,
      sourceId: it.sourceId,
      channel: it.channel,
      url: it.url,
      media: e.pm.media,
      metrics: Object.fromEntries(Object.entries(it.metrics || {}).filter(([, v]) => Number.isFinite(v))),
      engagement: e.engagement,
      publishedAt: it.publishedAt,
      collectedAt: now,
      ai: e.ai,
    };
    for (const k of /** @type {const} */ (['author', 'title', 'text', 'embed'])) if (typeof it[k] === 'string' && it[k]) post[k] = it[k];
    if (it.reactions?.length) post.reactions = it.reactions;
    if (it.comments?.length) post.comments = it.comments.slice(0, 5);
    if (it.sensitive) post.sensitive = true;
    const errors = validatePost(post);
    if (errors.length) {
      s.failed++;
      log(`帖子校验失败 ${e.id}: ${errors.join('; ')}`);
      continue;
    }
    entries.push({ post, files: e.pm.files, e });
  }

  // 7. 上传 / 推送；8. 服务端接受后才记已见
  let accepted;
  if (args.dryRun) {
    accepted = entries.map((x) => x.post.id);
    dryOut.posts.push(...entries.map((x) => x.post));
  } else {
    const res = await pusher.push(entries);
    accepted = res.accepted;
    for (const f of res.failed) log(`推送失败 ${f.id}: ${f.error}`);
    s.failed += res.failed.length;
  }
  s.pushed = accepted.length;
  const acc = new Set(accepted);
  for (const x of entries) if (acc.has(x.post.id)) {
    markSeen.push(x.post.id);
    remember.push(x.e);
  }
  for (const e of remember) {
    if (e.pm.imageHashes.length) state.addImageHashes(e.id, e.pm.imageHashes);
    if (e.textHash) state.addTextHash(e.id, e.textHash);
    state.addEngagement(e.channelKey, e.id, e.raw);
  }
  state.markSeen(markSeen);
  return s;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  mkdirSync(DATA, { recursive: true });
  const logger = createLogger(join(DATA, 'collector.log'));
  const log = logger('core');

  const configPath = join(ROOT, 'config', 'collector.json');
  if (!existsSync(configPath)) {
    log(`缺少配置文件 ${configPath}：请复制 config/collector.example.json 为 config/collector.json 并填写 server.url / ingestToken 等`);
    return 1;
  }
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    log(`配置文件 ${configPath} 不是合法 JSON: ${err.message}`);
    return 1;
  }

  const lockPath = join(DATA, 'collector.lock');
  if (!acquireLock(lockPath)) {
    log('上一次采集还在运行（data/collector.lock 未过期），本次跳过');
    return 0;
  }
  const release = () => {
    try {
      unlinkSync(lockPath);
    } catch {}
  };
  const onSignal = () => {
    release();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const started = Date.now();
  // dry-run 用独立状态库，不影响正式运行的已见记录
  const state = openState(join(DATA, args.dryRun ? 'collector.dry-run.db' : 'collector.db'));
  try {
    state.prune();
    const mediaDir = join(DATA, 'media');
    pruneMediaCache(mediaDir);
    const baseFetch = createFetch(config);
    const media = createMediaProcessor({ rootConfig: config, mediaDir, log: logger('media') });
    const judge = createJudge(config, { fetch: baseFetch, log: logger('llm') });
    const pusher = args.dryRun ? null : createPusher(config, { fetch: baseFetch, mediaDir, log: logger('push') });
    const dryOut = args.dryRun ? { generatedAt: new Date().toISOString(), summary: {}, posts: [], dropped: [] } : null;
    log(`开始${args.dryRun ? '（dry-run）' : ''}${args.source ? ` source=${args.source}` : ''}${args.force ? ' force' : ''} limit=${args.limit}`);
    if (args.source && !SOURCES.includes(args.source)) log(`未知来源 ${args.source}，可选: ${SOURCES.join(', ')}`);

    const summaries = {};
    for (const name of SOURCES) {
      const cfg = config.sources?.[name];
      if (args.source && args.source !== name) continue;
      if (!cfg) continue;
      if (!cfg.enabled && !args.source) continue;
      const slog = logger(name);
      const run = state.getRun(name);
      const intervalMs = (cfg.intervalMin ?? 60) * 60_000;
      // 计划任务按固定周期触发：留 1 分钟余量，免得启动时间的抖动让到点的源被跳过一轮
      if (!args.force && run.last_run_at && Date.now() - run.last_run_at < intervalMs - 60_000) {
        slog(`距上次运行不足 ${cfg.intervalMin ?? 60} 分钟，跳过（--force 可忽略）`);
        continue;
      }
      const t0 = Date.now();
      state.setRun(name, { last_run_at: t0 });
      const proxyDefault = !!cfg.proxy;
      /** @type {import('./source-api.js').SourceContext} */
      const ctx = {
        config: cfg,
        rootConfig: config,
        limit: args.limit,
        fetch: (url, init = {}) => baseFetch(url, { proxy: proxyDefault, ...init }),
        state: state.kv(name),
        log: slog,
        secretsDir: join(ROOT, '.secrets'),
        isSeen: (sourceId) => state.isSeen(postId(name, sourceId)),
      };
      try {
        const mod = await import(pathToFileURL(join(import.meta.dirname, 'sources', `${name}.js`)).href);
        const s = await runSource(name, mod, ctx, { state, media, judge, pusher, args, log: slog, dryOut });
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        summaries[name] = { ...s, seconds: Number(secs) };
        slog(`完成: fetched=${s.fetched} new=${s.new} dup=${s.dup} dropped=${s.dropped} pushed=${s.pushed} failed=${s.failed}（${secs}s）`);
        state.setRun(name, { last_ok_at: Date.now(), last_error: null });
      } catch (err) {
        if (err instanceof NeedsLoginError) {
          slog(`需要登录，跳过：${err.hint}`);
          summaries[name] = { needsLogin: err.hint };
        } else {
          slog('失败:', err);
          summaries[name] = { error: err.message };
        }
        state.setRun(name, { last_error: String(err.message).slice(0, 500) });
      }
    }
    if (dryOut) {
      dryOut.summary = summaries;
      writeFileSync(join(DATA, 'dry-run.json'), JSON.stringify(dryOut, null, 2));
      log(`dry-run 结果写入 data/dry-run.json：${dryOut.posts.length} 条帖子，${dryOut.dropped.length} 条低分丢弃`);
    }
    log(`结束，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return 0;
  } finally {
    state.close();
    release();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
