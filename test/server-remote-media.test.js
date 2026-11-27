// 远端媒体(P2P)的服务器侧行为测试:注册、HEAD 语义、无对等端时的错误、中转拉流。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server/app.js';
import { startMediaPeer } from '../src/media-peer/index.js';

const TOKEN = 'ingest-token';

let app;
let dataDir;
let baseUrl;
let mediaPeer;
let peerMediaDir;

function sha1(buf) {
  return createHash('sha1').update(buf).digest('hex');
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'fc-rm-server-'));
  peerMediaDir = await mkdtemp(path.join(os.tmpdir(), 'fc-rm-peer-'));
  app = createApp({ dataDir, ingestToken: TOKEN, halfLifeHours: 72, iceServers: [] });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  mediaPeer?.stop();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
  await rm(peerMediaDir, { recursive: true, force: true });
});

const ingestHeaders = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

test('注册远端媒体:无对等端时 peerOnline=false,注册本身成功', async () => {
  const res = await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: ['a'.repeat(40) + '.mp4'] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.registered, 1);
  assert.equal(body.peerOnline, false);
});

test('注册非法文件名被拒', async () => {
  const res = await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: ['../../etc/passwd'] }),
  });
  assert.equal(res.status, 400);
});

test('HEAD:登记为远端的文件算存在,未登记的 404', async () => {
  const remote = 'b'.repeat(40) + '.mp4';
  await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: [remote] }),
  });
  const hit = await fetch(`${baseUrl}/api/ingest/media/${remote}`, { method: 'HEAD', headers: ingestHeaders });
  assert.equal(hit.status, 200);
  const miss = await fetch(`${baseUrl}/api/ingest/media/${'c'.repeat(40)}.mp4`, { method: 'HEAD', headers: ingestHeaders });
  assert.equal(miss.status, 404);
});

test('对等端不在线时 /media 远端文件返回 503', async () => {
  const name = 'd'.repeat(40) + '.mp4';
  await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: [name] }),
  });
  const res = await fetch(`${baseUrl}/media/${name}`);
  assert.equal(res.status, 503);
});

test('信令:对等端不在线时 /api/rtc/offer 返回 503', async () => {
  const res = await fetch(`${baseUrl}/api/rtc/offer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: 'v=0\r\n' + 'x'.repeat(200), type: 'offer' }),
  });
  assert.ok([503, 504].includes(res.status));
});

test('中转拉流:对等端在线时 /media 远端文件流式返回且字节一致', async (t) => {
  // 造一个 300KB 的文件放在对等端媒体目录
  const payload = Buffer.alloc(300 * 1024, 7);
  const name = sha1(payload) + '.mp4';
  await writeFile(path.join(peerMediaDir, name), payload);
  // 注册远端
  const reg = await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: [name] }),
  });
  assert.equal(reg.status, 200);
  // 启动对等端指向本地服务器(不用 STUN,局域网 host candidate)
  mediaPeer = await startMediaPeer({ serverUrl: baseUrl, token: TOKEN, mediaDir: peerMediaDir, stun: '' });
  // 等对等端上线
  let online = false;
  for (let i = 0; i < 50 && !online; i++) {
    const ice = await (await fetch(`${baseUrl}/api/rtc/ice`)).json();
    online = ice.peerOnline;
    if (!online) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(online, '对等端应该在 5 秒内上线');
  // 中转拉取
  const res = await fetch(`${baseUrl}/media/${name}`);
  assert.equal(res.status, 200);
  assert.equal(Number(res.headers.get('content-length')), payload.length);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.length, payload.length);
  assert.equal(sha1(buf), sha1(payload));
});

test('服务器收到实体文件后,远端登记被注销', async () => {
  const payload = Buffer.alloc(1024, 3);
  const name = sha1(payload) + '.webp';
  await fetch(`${baseUrl}/api/ingest/remote`, {
    method: 'POST',
    headers: ingestHeaders,
    body: JSON.stringify({ files: [name] }),
  });
  assert.ok(app.db.isRemote(name));
  // PUT 实体文件
  const put = await fetch(`${baseUrl}/api/ingest/media/${name}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' },
    body: payload,
  });
  assert.ok([200, 201].includes(put.status));
  assert.ok(!app.db.isRemote(name));
});
