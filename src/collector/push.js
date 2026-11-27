// 推送到服务端:媒体 HEAD → PUT;大文件(mediaPeer 开启时)只登记为远端、不传实体,观看走 P2P/中转。
import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join } from 'node:path';

export const POST_BATCH = 20;

/**
 * @param {any} rootConfig
 * @param {{fetch: Function, mediaDir: string, log?: (...a: any[]) => void}} deps
 */
export function createPusher(rootConfig, { fetch, mediaDir, log = () => {} }) {
  const base = String(rootConfig.server?.url || '').replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${rootConfig.server?.ingestToken ?? ''}` };
  const proxy = rootConfig.server?.proxy ?? false;
  const remoteThreshold = (rootConfig.mediaPeer?.enabled ? (rootConfig.mediaPeer.remoteMediaKB ?? 1500) : Infinity) * 1024;
  /** 本次运行已确认存在的文件 */
  const present = new Set();

  /** @param {string} name */
  async function ensureMedia(name) {
    if (present.has(name)) return;
    const url = `${base}/api/ingest/media/${name}`;
    const head = await fetch(url, { method: 'HEAD', headers: auth, proxy });
    if (head.status === 200) {
      present.add(name);
      return;
    }
    if (head.status !== 404) throw new Error(`HEAD ${name} → HTTP ${head.status}`);
    const body = await readFile(join(mediaDir, name));
    const put = await fetch(url, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      body,
      proxy,
      timeoutMs: 300_000,
    });
    await put.body?.cancel().catch(() => {});
    if (put.status !== 200 && put.status !== 201) throw new Error(`PUT ${name} → HTTP ${put.status}`);
    present.add(name);
  }

  return {
    /**
     * @param {{post: import('../shared/post.js').Post, files: string[]}[]} entries
     * @returns {Promise<{accepted: string[], failed: {id: string, error: string}[]}>}
     */
    async push(entries) {
      /** @type {{id: string, error: string}[]} */
      const failed = [];
      const ready = [];
      // 大文件不走服务器存储:登记为远端(媒体对等端持有),观看走 P2P/中转
      const remoteFiles = new Set();
      for (const { post, files } of entries) {
        for (const name of files) {
          let size = 0;
          try {
            size = statSync(join(mediaDir, name)).size;
          } catch {
            continue;
          }
          for (const m of post.media ?? []) {
            if (m.file === name) {
              m.size = size;
              if (size > remoteThreshold) {
                m.remote = true;
                remoteFiles.add(name);
              }
            }
          }
        }
      }
      if (remoteFiles.size) {
        try {
          const res = await fetch(`${base}/api/ingest/remote`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ files: [...remoteFiles] }),
            proxy,
            timeoutMs: 30_000,
          });
          const text = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
          const result = JSON.parse(text);
          if (!result.peerOnline) log(`远端媒体已登记 ${remoteFiles.size} 个,但对等端不在线(观看暂走不通)`);
        } catch (err) {
          for (const { post } of entries) failed.push({ id: post.id, error: `远端媒体登记失败: ${err.message}` });
          return { accepted: [], failed };
        }
      }
      for (const { post, files } of entries) {
        try {
          for (const name of files) {
            if (remoteFiles.has(name)) continue; // 远端文件不上传实体
            await ensureMedia(name);
          }
          ready.push(post);
        } catch (err) {
          failed.push({ id: post.id, error: `媒体上传失败: ${err.message}` });
        }
      }
      const accepted = [];
      for (let i = 0; i < ready.length; i += POST_BATCH) {
        const batch = ready.slice(i, i + POST_BATCH);
        try {
          const res = await fetch(`${base}/api/ingest/posts`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ posts: batch }),
            proxy,
            timeoutMs: 60_000,
          });
          const text = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
          const result = JSON.parse(text);
          const rejected = new Map((result.rejected || []).map((r) => [r.id, r.errors]));
          for (const post of batch) {
            if (rejected.has(post.id)) failed.push({ id: post.id, error: `服务端拒收: ${JSON.stringify(rejected.get(post.id))}` });
            else accepted.push(post.id);
          }
        } catch (err) {
          log(`推送失败（${batch.length} 条）: ${err.message}`);
          for (const post of batch) failed.push({ id: post.id, error: err.message });
        }
      }
      return { accepted, failed };
    },
  };
}
