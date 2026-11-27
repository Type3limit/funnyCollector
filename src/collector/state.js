// 采集端本地状态（node:sqlite）：已见 id、各源 KV、图片 dHash / 文本哈希、互动历史、运行记录。
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const RETAIN_MS = 30 * 24 * 3600_000;
const ENGAGEMENT_KEEP = 300;

/**
 * @param {string} dbPath  如 data/collector.db；':memory:' 用于测试
 */
export function openState(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (source TEXT NOT NULL, key TEXT NOT NULL, value TEXT, at INTEGER NOT NULL,
      PRIMARY KEY (source, key));
    CREATE TABLE IF NOT EXISTS image_hash (hash TEXT NOT NULL, post_id TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS image_hash_at ON image_hash (at);
    CREATE TABLE IF NOT EXISTS text_hash (hash TEXT PRIMARY KEY, post_id TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS engagement (channel TEXT NOT NULL, post_id TEXT NOT NULL, raw REAL NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS engagement_channel ON engagement (channel, at);
    CREATE TABLE IF NOT EXISTS runs (source TEXT PRIMARY KEY, last_run_at INTEGER, last_ok_at INTEGER, last_error TEXT);
  `);

  const q = {
    isSeen: db.prepare('SELECT 1 FROM seen WHERE id = ?'),
    markSeen: db.prepare('INSERT INTO seen (id, at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at'),
    kvGet: db.prepare('SELECT value FROM kv WHERE source = ? AND key = ?'),
    kvSet: db.prepare(
      'INSERT INTO kv (source, key, value, at) VALUES (?, ?, ?, ?) ON CONFLICT(source, key) DO UPDATE SET value = excluded.value, at = excluded.at',
    ),
    kvDel: db.prepare('DELETE FROM kv WHERE source = ? AND key = ?'),
    imgAll: db.prepare('SELECT hash FROM image_hash WHERE at >= ?'),
    imgAdd: db.prepare('INSERT INTO image_hash (hash, post_id, at) VALUES (?, ?, ?)'),
    textHas: db.prepare('SELECT 1 FROM text_hash WHERE hash = ? AND at >= ?'),
    textAdd: db.prepare(
      'INSERT INTO text_hash (hash, post_id, at) VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET at = excluded.at, post_id = excluded.post_id',
    ),
    engHist: db.prepare('SELECT raw FROM engagement WHERE channel = ? ORDER BY at DESC, rowid DESC LIMIT ?'),
    engAdd: db.prepare('INSERT INTO engagement (channel, post_id, raw, at) VALUES (?, ?, ?, ?)'),
    engTrim: db.prepare(
      'DELETE FROM engagement WHERE channel = ? AND rowid NOT IN (SELECT rowid FROM engagement WHERE channel = ? ORDER BY at DESC, rowid DESC LIMIT ?)',
    ),
    runGet: db.prepare('SELECT last_run_at, last_ok_at, last_error FROM runs WHERE source = ?'),
    runUpsert: db.prepare(`INSERT INTO runs (source, last_run_at, last_ok_at, last_error) VALUES (?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET last_run_at = excluded.last_run_at, last_ok_at = excluded.last_ok_at, last_error = excluded.last_error`),
  };

  const tx = (fn) => {
    db.exec('BEGIN');
    try {
      fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  return {
    /** @param {string} id */
    isSeen: (id) => !!q.isSeen.get(id),
    /** @param {string[]} ids */
    markSeen(ids, now = Date.now()) {
      tx(() => ids.forEach((id) => q.markSeen.run(id, now)));
    },
    /** 本源私有 KV（值 JSON 序列化） @param {string} source */
    kv(source) {
      return {
        get(key) {
          const row = /** @type {any} */ (q.kvGet.get(source, key));
          return row ? JSON.parse(row.value) : undefined;
        },
        set(key, value) {
          if (value === undefined) q.kvDel.run(source, key);
          else q.kvSet.run(source, key, JSON.stringify(value), Date.now());
        },
      };
    },
    /** 近 30 天的图片 dHash */
    recentImageHashes(now = Date.now()) {
      return q.imgAll.all(now - RETAIN_MS).map((r) => BigInt(`0x${r.hash}`));
    },
    /** @param {string} postId @param {bigint[]} hashes */
    addImageHashes(postId, hashes, now = Date.now()) {
      tx(() => hashes.forEach((h) => q.imgAdd.run(h.toString(16).padStart(16, '0'), postId, now)));
    },
    /** @param {string} hash */
    hasTextHash: (hash, now = Date.now()) => !!q.textHas.get(hash, now - RETAIN_MS),
    addTextHash(postId, hash, now = Date.now()) {
      q.textAdd.run(hash, postId, now);
    },
    /** 本频道最近 n 个互动原始值 @param {string} channel */
    engagementHistory: (channel, n = ENGAGEMENT_KEEP) => q.engHist.all(channel, n).map((r) => Number(r.raw)),
    addEngagement(channel, postId, raw, now = Date.now()) {
      q.engAdd.run(channel, postId, raw, now);
      q.engTrim.run(channel, channel, ENGAGEMENT_KEEP);
    },
    /** @param {string} source @returns {{last_run_at: number|null, last_ok_at: number|null, last_error: string|null}} */
    getRun(source) {
      const row = /** @type {any} */ (q.runGet.get(source));
      return row ? { ...row } : { last_run_at: null, last_ok_at: null, last_error: null };
    },
    /** @param {string} source @param {{last_run_at?: number, last_ok_at?: number, last_error?: string|null}} patch */
    setRun(source, patch) {
      const cur = this.getRun(source);
      const next = { ...cur, ...patch };
      q.runUpsert.run(source, next.last_run_at, next.last_ok_at, next.last_error);
    },
    /** 删 30 天前的条目 */
    prune(now = Date.now()) {
      const cutoff = now - RETAIN_MS;
      for (const t of ['seen', 'image_hash', 'text_hash', 'engagement']) {
        db.prepare(`DELETE FROM ${t} WHERE at < ?`).run(cutoff);
      }
    },
    close: () => db.close(),
  };
}

/** @typedef {ReturnType<typeof openState>} State */
