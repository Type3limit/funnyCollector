// SQLite 存储：posts 表（抽取列 + 完整 Post JSON）、偏好计数 prefs、元信息 meta。
import { DatabaseSync } from 'node:sqlite';
import * as rank from './rank.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  channel      TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  ingested_at  INTEGER NOT NULL,
  hidden       INTEGER NOT NULL,         -- 1 = 永不下发（isHidden || nsfw ≥ 2）
  nsfw         INTEGER NOT NULL,
  funny        REAL NOT NULL,
  engagement   REAL NOT NULL,
  tags         TEXT NOT NULL,            -- JSON 数组（去重后）
  hot          REAL NOT NULL,
  seen         INTEGER NOT NULL DEFAULT 0,
  up           INTEGER NOT NULL DEFAULT 0,
  down         INTEGER NOT NULL DEFAULT 0,
  fav_at       INTEGER,                  -- NULL = 未收藏
  data         TEXT NOT NULL             -- 完整 Post JSON
);
CREATE INDEX IF NOT EXISTS posts_best       ON posts(hot DESC, id) WHERE hidden = 0 AND seen = 0;
CREATE INDEX IF NOT EXISTS posts_best_funny ON posts(hot DESC, id) WHERE hidden = 0 AND seen = 0 AND funny >= 5;
CREATE INDEX IF NOT EXISTS posts_latest  ON posts(published_at DESC, id) WHERE hidden = 0;
CREATE INDEX IF NOT EXISTS posts_fav     ON posts(fav_at DESC, id) WHERE fav_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS posts_channel ON posts(source, channel, published_at);
DROP INDEX IF EXISTS posts_nsfw;
-- 公开站点：老库里 nsfw ≥ 2 的帖子一并标为不下发
UPDATE posts SET hidden = 1 WHERE nsfw >= 2 AND hidden = 0;
-- 偏好计数：kind 'c' = 频道 key（source/channel），'t' = 标签
CREATE TABLE IF NOT EXISTS prefs (
  kind TEXT NOT NULL,
  key  TEXT NOT NULL,
  up   INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  fav  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
-- 远端媒体登记表:文件在媒体对等端(家里机器),服务器不存,只记注册。
CREATE TABLE IF NOT EXISTS remote_media (
  name TEXT PRIMARY KEY,
  at   INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** hidden := ai.ad || ai.politics || ai.tragedy || ai.gore */
export const isHidden = (ai) => Boolean(ai.ad || ai.politics || ai.tragedy || ai.gore);

/** 站点公开且服务器在大陆：hidden 与 nsfw ≥ 2（色情 / 露骨）都永不下发。 */
export const isWithheld = (ai) => isHidden(ai) || ai.nsfw >= 2;

export const TABS = Object.freeze(['best', 'latest', 'fav']);
const ORDER_COL = { best: 'hot', latest: 'published_at', fav: 'fav_at' };

const channelKey = (source, channel) => `${source}/${channel}`;
const uniqTags = (tags) => [...new Set(tags.filter((t) => typeof t === 'string' && t))];

/** 游标：base64url(JSON [tab, 排序键, id])。 */
export function encodeCursor(tab, k, id) {
  return Buffer.from(JSON.stringify([tab, k, id])).toString('base64url');
}

/** @returns {{k: number, id: string}|null} null = 非法 */
export function decodeCursor(tab, cursor) {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 3 && v[0] === tab && Number.isFinite(v[1]) && typeof v[2] === 'string') {
      return { k: v[1], id: v[2] };
    }
  } catch {}
  return null;
}

export class FeedDb {
  /**
   * @param {string} file  数据库路径（':memory:' 也行）
   * @param {{halfLifeHours: number}} opts
   */
  constructor(file, { halfLifeHours }) {
    this.halfLifeHours = halfLifeHours;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const p = (sql) => this.db.prepare(sql);
    this.s = {
      getState: p('SELECT source, channel, tags, up, down, fav_at FROM posts WHERE id = ?'),
      upsert: p(`INSERT INTO posts (id, source, channel, published_at, ingested_at, hidden, nsfw, funny, engagement, tags, hot, data)
        VALUES ($id, $source, $channel, $publishedAt, $now, $hidden, $nsfw, $funny, $engagement, $tags, $hot, $data)
        ON CONFLICT(id) DO UPDATE SET source = excluded.source, channel = excluded.channel,
          published_at = excluded.published_at, ingested_at = excluded.ingested_at, hidden = excluded.hidden,
          nsfw = excluded.nsfw, funny = excluded.funny, engagement = excluded.engagement, tags = excluded.tags,
          hot = excluded.hot, data = excluded.data`),
      prefAdd: p(`INSERT INTO prefs (kind, key, up, down, fav) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(kind, key) DO UPDATE SET up = up + excluded.up, down = down + excluded.down, fav = fav + excluded.fav`),
      prefAll: p('SELECT kind, key, up, down, fav FROM prefs'),
      setFeedback: p('UPDATE posts SET up = ?, down = ?, fav_at = ? WHERE id = ?'),
      setSeen: p('UPDATE posts SET seen = 1 WHERE id = ? AND seen = 0'),
      rankRows: p('SELECT id, source, channel, tags, funny, engagement, published_at FROM posts'),
      setHot: p('UPDATE posts SET hot = ? WHERE id = ?'),
      setMeta: p('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
      getMeta: p('SELECT v FROM meta WHERE k = ?'),
      retention: p('DELETE FROM posts WHERE fav_at IS NULL AND published_at < ?'),
      media: p(`SELECT DISTINCT name FROM (
          SELECT json_extract(m.value, '$.file') AS name FROM posts, json_each(posts.data, '$.media') AS m
          UNION ALL
          SELECT json_extract(m.value, '$.thumb') AS name FROM posts, json_each(posts.data, '$.media') AS m
        ) WHERE name IS NOT NULL`),
      remoteAdd: p('INSERT INTO remote_media (name, at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at'),
      remoteHas: p('SELECT 1 FROM remote_media WHERE name = ?'),
      remoteDel: p('DELETE FROM remote_media WHERE name = ?'),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.feedStmts = new Map();
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** @returns {Map<string, {up: number, down: number, fav: number}>} key = `c:<channelKey>` / `t:<tag>` */
  #loadPrefs() {
    const map = new Map();
    for (const r of this.s.prefAll.all()) map.set(`${r.kind}:${r.key}`, r);
    return map;
  }

  #hot(prefs, source, channel, tags, funny, engagement, publishedAt) {
    const adj = rank.prefAdj(
      prefs.get(`c:${channelKey(source, channel)}`),
      tags.map((t) => prefs.get(`t:${t}`)),
    );
    return rank.hot(rank.base(funny, engagement, adj), publishedAt, this.halfLifeHours);
  }

  /** 把一条帖子的反馈增量记到它的频道 key 和每个标签上。 */
  #applyPrefDelta(source, channel, tags, d) {
    if (!d.up && !d.down && !d.fav) return;
    this.s.prefAdd.run('c', channelKey(source, channel), d.up, d.down, d.fav);
    for (const t of tags) this.s.prefAdd.run('t', t, d.up, d.down, d.fav);
  }

  /**
   * 批量 upsert（已校验的 Post）。刷新内容字段与 hot，保留 seen / 反馈。
   * @param {any[]} posts
   * @param {number} [now]
   */
  upsertPosts(posts, now = Date.now()) {
    if (!posts.length) return 0;
    const prefs = this.#loadPrefs();
    this.#tx(() => {
      for (const post of posts) {
        const { feedback: _f, seen: _s, ...clean } = post;
        const tags = uniqTags(post.ai.tags);
        // 已有反馈的帖子换了频道/标签时，把偏好计数一起迁过去
        const old = this.s.getState.get(post.id);
        if (old && (old.up || old.down || old.fav_at !== null)) {
          const d = { up: old.up, down: old.down, fav: old.fav_at !== null ? 1 : 0 };
          this.#applyPrefDelta(old.source, old.channel, JSON.parse(old.tags), { up: -d.up, down: -d.down, fav: -d.fav });
          this.#applyPrefDelta(post.source, post.channel, tags, d);
        }
        this.s.upsert.run({
          id: post.id,
          source: post.source,
          channel: post.channel,
          publishedAt: post.publishedAt,
          now,
          hidden: isWithheld(post.ai) ? 1 : 0,
          nsfw: post.ai.nsfw,
          funny: post.ai.funny,
          engagement: post.engagement,
          tags: JSON.stringify(tags),
          hot: this.#hot(prefs, post.source, post.channel, tags, post.ai.funny, post.engagement, post.publishedAt),
          data: JSON.stringify(clean),
        });
      }
      this.s.setMeta.run('lastIngestAt', String(now));
    });
    return posts.length;
  }

  /** 按当前偏好重算全部 hot。 */
  recomputeHot() {
    const prefs = this.#loadPrefs();
    this.#tx(() => {
      for (const r of this.s.rankRows.iterate()) {
        this.s.setHot.run(
          this.#hot(prefs, r.source, r.channel, JSON.parse(r.tags), r.funny, r.engagement, r.published_at),
          r.id,
        );
      }
    });
  }

  /**
   * @param {{tab: 'best'|'latest'|'fav', source?: string, channel?: string, limit: number, cursor?: {k: number, id: string}|null}} q
   * @returns {{items: string[], nextCursor: string|null}} items 为 FeedItem 的 JSON 文本
   */
  feed(q) {
    const col = ORDER_COL[q.tab];
    const key = `${q.tab}|${q.source ? 1 : 0}|${q.channel ? 1 : 0}|${q.cursor ? 1 : 0}`;
    let stmt = this.feedStmts.get(key);
    if (!stmt) {
      const where = ['hidden = 0'];
      if (q.tab === 'best') where.push('seen = 0', 'funny >= 5');
      if (q.tab === 'fav') where.push('fav_at IS NOT NULL');
      if (q.source) where.push('source = $source');
      if (q.channel) where.push('channel = $channel');
      if (q.cursor) where.push(`(${col} < $k OR (${col} = $k AND id > $id))`);
      stmt = this.db.prepare(`SELECT id, ${col} AS k, seen, up, down, fav_at, data FROM posts
        WHERE ${where.join(' AND ')} ORDER BY ${col} DESC, id ASC LIMIT $limit`);
      this.feedStmts.set(key, stmt);
    }
    const params = { limit: q.limit + 1 };
    if (q.source) params.source = q.source;
    if (q.channel) params.channel = q.channel;
    if (q.cursor) Object.assign(params, { k: q.cursor.k, id: q.cursor.id });
    const rows = stmt.all(params);
    const more = rows.length > q.limit;
    if (more) rows.pop();
    const items = rows.map(
      (r) =>
        `${r.data.slice(0, -1)},"feedback":{"up":${r.up === 1},"down":${r.down === 1},"fav":${r.fav_at !== null}},"seen":${r.seen === 1}}`,
    );
    const last = rows.at(-1);
    return { items, nextCursor: more ? encodeCursor(q.tab, last.k, last.id) : null };
  }

  channels() {
    return this.db
      .prepare(`SELECT source, channel, COUNT(*) AS total, SUM(seen = 0) AS unseen FROM posts
        WHERE hidden = 0 GROUP BY source, channel ORDER BY total DESC, source, channel`)
      .all()
      .map((r) => ({ source: r.source, channel: r.channel, total: r.total, unseen: r.unseen ?? 0 }));
  }

  /**
   * @param {string} id
   * @param {'up'|'down'|'fav'|'unfav'|'clear'} action
   * @returns {boolean} false = 帖子不存在
   */
  feedback(id, action, now = Date.now()) {
    return this.#tx(() => {
      const row = this.s.getState.get(id);
      if (!row) return false;
      const old = { up: row.up, down: row.down, fav: row.fav_at !== null ? 1 : 0 };
      const next = { ...old };
      if (action === 'up') Object.assign(next, { up: 1, down: 0 });
      else if (action === 'down') Object.assign(next, { up: 0, down: 1 });
      else if (action === 'clear') Object.assign(next, { up: 0, down: 0 });
      else if (action === 'fav') next.fav = 1;
      else if (action === 'unfav') next.fav = 0;
      const d = { up: next.up - old.up, down: next.down - old.down, fav: next.fav - old.fav };
      if (!d.up && !d.down && !d.fav) return true;
      this.s.setFeedback.run(next.up, next.down, next.fav ? (row.fav_at ?? now) : null, id);
      this.#applyPrefDelta(row.source, row.channel, JSON.parse(row.tags), d);
      return true;
    });
  }

  /** @param {string[]} ids */
  markSeen(ids) {
    if (!ids.length) return 0;
    return this.#tx(() => ids.reduce((n, id) => n + Number(this.s.setSeen.run(id).changes), 0));
  }

  stats() {
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM posts').get().n;
    const unseen = this.db.prepare('SELECT COUNT(*) AS n FROM posts WHERE hidden = 0 AND seen = 0').get().n;
    const bySource = {};
    for (const r of this.db.prepare('SELECT source, COUNT(*) AS n FROM posts GROUP BY source').all()) bySource[r.source] = r.n;
    const last = this.s.getMeta.get('lastIngestAt');
    return { posts: total, unseen, lastIngestAt: last ? Number(last.v) : null, bySource };
  }

  /** 删除早于 cutoff 的非收藏帖子，返回删除条数。 */
  deleteOlderThan(cutoffMs) {
    return Number(this.s.retention.run(cutoffMs).changes);
  }

  /** @returns {Set<string>} 仍被引用的媒体文件名 */
  referencedMedia() {
    return new Set(this.s.media.all().map((r) => r.name));
  }

  /** 登记一个远端媒体(文件在媒体对等端)。 @param {string} name */
  registerRemote(name, now = Date.now()) {
    this.s.remoteAdd.run(name, now);
  }

  /** @param {string} name @returns {boolean} 该媒体是否登记为远端 */
  isRemote(name) {
    return !!this.s.remoteHas.get(name);
  }

  /** 注销远端媒体(例如服务器后来又收到了实体文件)。 @param {string} name */
  unregisterRemote(name) {
    this.s.remoteDel.run(name);
  }
}
