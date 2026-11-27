// Service Worker:只负责一件事——media/* 请求先查 CacheStorage(页面侧 P2P 拉好放进去的),
// 命中就直接给,不碰服务器;没命中放走网络(服务器中转或本地文件)。
// 注意:RTCPeerConnection 在 Service Worker 里不存在(Chromium 实测),所以 P2P 本体在页面 p2p.js。
'use strict';

const CACHE_NAME = 'fc-media-v1';

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!/^\/[^/]*media\/[0-9a-f]{40}\.\w+$/.test(url.pathname)) return;
  if (event.request.method !== 'GET') return;
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const hit = await cache.match(event.request.url);
      return hit ?? fetch(event.request);
    }),
  );
});

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
