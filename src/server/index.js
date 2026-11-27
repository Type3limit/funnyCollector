// 服务端入口：读环境变量 → 建数据目录 → 监听 → 定时保留期清理 → 优雅退出。
// 本地：node --env-file=<file> src/server/index.js
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const env = process.env;
const num = (key, def) => {
  const v = env[key] === undefined || env[key] === '' ? def : Number(env[key]);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`${key} 应为正数`);
  return v;
};

if (!env.INGEST_TOKEN) {
  console.error('缺少环境变量：INGEST_TOKEN');
  process.exit(1);
}

const port = num('PORT', 18850);
const host = env.HOST || '127.0.0.1';
const dataDir = path.resolve(env.DATA_DIR || fileURLToPath(new URL('../../data/server/', import.meta.url)));

const app = createApp({
  dataDir,
  ingestToken: env.INGEST_TOKEN,
  retentionDays: num('RETENTION_DAYS', 30),
  halfLifeHours: num('HALF_LIFE_HOURS', 72),
  // 逗号分隔,如 stun:nasbridge.online:3478;浏览器在 SW 里用它做 ICE gathering
  iceServers: (env.ICE_SERVERS || 'stun:nasbridge.online:3478')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((urls) => ({ urls })),
});

const retention = () => app.runRetention().catch((err) => console.error('[retention] 失败', err));
const firstRun = setTimeout(retention, 60_000);
const daily = setInterval(retention, 24 * 3600 * 1000);
firstRun.unref();
daily.unref();

app.server.listen(port, host, () => {
  const addr = app.server.address();
  console.log(`[server] 乐子收集器 listening on http://${addr.address}:${addr.port}  data=${dataDir}`);
});
app.server.on('error', (err) => {
  console.error('[server] 启动失败', err);
  process.exit(1);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[server] 收到 ${signal}，正在退出`);
  clearTimeout(firstRun);
  clearInterval(daily);
  setTimeout(() => {
    app.server.closeAllConnections();
    process.exit(0);
  }, 5000).unref();
  await app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
