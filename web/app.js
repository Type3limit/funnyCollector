// 乐子收集器前端：朋友圈式信息流。无框架、无构建；所有地址都是相对路径（部署在 /fun/ 下）。

const $ = (sel, root = document) => root.querySelector(sel);

/** 小型 DOM 构造器；字符串一律作为文本节点插入（不用 innerHTML，杜绝注入）。 */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

// ---------------------------------------------------------------- 设置

const SETTINGS_KEY = 'fc.settings';
const settings = { stealth: false, nsfw: false, disguise: false };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
} catch {}
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const canHover = matchMedia('(hover: hover)').matches;

// ---------------------------------------------------------------- 状态

const state = {
  tab: 'best',
  source: '',
  channel: '',
  cursor: null,
  loading: false,
  done: false,
  failed: false,
  gen: 0,
  /** @type {Map<string, any>} */
  items: new Map(),
  /** @type {{source: string, channel: string, total: number, unseen: number}[]} */
  channels: [],
};

const els = {
  feed: $('#feed'),
  status: $('#feed-status'),
  sentinel: $('#sentinel'),
  chips: $('#chips'),
  settings: $('#settings'),
  login: $('#login'),
  app: $('#app'),
  lightbox: $('#lightbox'),
  lbImg: $('#lb-img'),
  boss: $('#boss'),
  toast: $('#toast'),
};

// ---------------------------------------------------------------- API

class AuthError extends Error {}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    showLogin();
    throw new AuthError('未登录');
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = (await res.json()).error || msg;
    } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

let toastTimer;
function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 2200);
}

// ---------------------------------------------------------------- 格式化

const SOURCE_LABEL = { telegram: 'Telegram', bilibili: 'B站', tieba: '贴吧', hotlist: '热榜', x: 'X' };
const pad2 = (n) => String(n).padStart(2, '0');

function relTime(ms) {
  const now = Date.now();
  const diff = now - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  const d = new Date(ms);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (ms >= today.getTime()) return `${Math.floor(diff / 3_600_000)}小时前`;
  if (ms >= today.getTime() - 86_400_000) return `昨天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (diff < 7 * 86_400_000) return `${Math.ceil((today.getTime() - ms) / 86_400_000)}天前`;
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function fmtCount(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 1e8) return `${(n / 1e8).toFixed(1).replace(/\.0$/, '')}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
  return String(n);
}

function fmtDuration(s) {
  if (!Number.isFinite(s)) return '';
  s = Math.round(s);
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

function hashHue(str) {
  let h = 0;
  for (const ch of str) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

const initial = (name) => (Array.from(name.replace(/^[\s@#·【\[(（]+/, ''))[0] || '?').toUpperCase();
const isHttp = (u) => typeof u === 'string' && /^https?:\/\//.test(u);
const mediaUrl = (name) => `media/${name}`;

// ---------------------------------------------------------------- 卡片

function renderCard(item) {
  const nsfw = (item.ai?.nsfw ?? 0) >= 1 || item.sensitive === true;
  const ai = item.ai ?? {};
  const card = h('article', { class: `card${nsfw ? ' nsfw' : ''}`, dataset: { id: item.id } });

  const avatar = h(
    'div',
    { class: 'avatar', style: { background: `hsl(${hashHue(item.channel)} 52% 48%)` }, 'aria-hidden': 'true' },
    initial(item.channel),
  );

  const metaBits = [item.author, relTime(item.publishedAt), SOURCE_LABEL[item.source] ?? item.source].filter(Boolean);
  const head = h(
    'header',
    { class: 'card-head' },
    h('span', { class: 'channel' }, item.channel),
    h('span', { class: 'meta' }, metaBits.join(' · ')),
  );

  // 正文（标题 / 文本 / 媒体），NSFW 时整体打码
  const content = h('div', { class: 'content' });
  const title = item.title || ai.summary;
  if (title) content.append(h('div', { class: 'title' }, title));
  const text = (item.text ?? '').trim();
  if (text && text !== title) {
    const long = text.length > 140 || text.split('\n').length > 6;
    const p = h('div', { class: `text${long ? ' clamp' : ''}` }, text);
    content.append(p);
    if (long) {
      content.append(
        h('button', {
          type: 'button',
          class: 'link-btn more',
          onclick: (e) => {
            const open = p.classList.toggle('clamp');
            e.currentTarget.textContent = open ? '展开' : '收起';
          },
        }, '展开'),
      );
    }
  }
  const media = renderMedia(item);
  if (media) content.append(media);

  let body = content;
  if (nsfw) {
    body = h(
      'div',
      { class: 'sens-wrap' },
      content,
      h('button', {
        type: 'button',
        class: 'sens-cover',
        onclick: () => card.classList.add('revealed'),
      }, h('b', {}, ai.nsfw >= 2 ? '🔞 NSFW' : '⚠️ 可能不适宜'), h('span', {}, '点一下查看')),
    );
  }

  const main = h('div', { class: 'card-main' }, head, body);

  const extras = renderStats(item);
  if (extras) main.append(extras);

  const aiLine = h(
    'div',
    { class: 'ai-line' },
    h('span', { class: `score s${Math.min(10, Math.max(0, Math.round(ai.funny ?? 0)))}` }, `乐子分 ${ai.funny ?? '?'}`),
    ai.category ? h('span', { class: 'cat' }, ai.category) : null,
    (ai.tags ?? []).slice(0, 5).map((t) => h('span', { class: 'tag' }, `#${t}`)),
  );
  main.append(aiLine);

  if (ai.explain && ai.explain.trim()) {
    main.append(h('details', { class: 'explain' }, h('summary', {}, '💡 梗解释'), h('div', { class: 'explain-body' }, ai.explain)));
  }

  if (Array.isArray(item.comments) && item.comments.length) {
    main.append(
      h(
        'div',
        { class: 'comments' },
        item.comments.slice(0, 5).map((c) =>
          h(
            'div',
            { class: 'comment' },
            c.author ? h('span', { class: 'c-author' }, `${c.author}：`) : null,
            h('span', { class: 'c-text' }, c.text),
            c.likes ? h('span', { class: 'c-likes' }, ` 👍${fmtCount(c.likes)}`) : null,
          ),
        ),
      ),
    );
  }

  main.append(renderActions(item, card));
  card.append(avatar, main);
  return card;
}

/** 表情回应 + 关键指标（播放 / 点赞 / 评论 / 热榜名次）。 */
function renderStats(item) {
  const bits = [];
  for (const r of item.reactions ?? []) bits.push(h('span', { class: 'reaction' }, `${r.emoji} ${fmtCount(r.count)}`));
  const m = item.metrics ?? {};
  if (Number.isFinite(m.rank)) bits.push(h('span', { class: 'metric rank' }, `🔥 第 ${m.rank} 名`));
  if (!item.reactions?.length) {
    if (m.views) bits.push(h('span', { class: 'metric' }, `▶ ${fmtCount(m.views)}`));
    if (m.likes) bits.push(h('span', { class: 'metric' }, `👍 ${fmtCount(m.likes)}`));
    if (m.comments) bits.push(h('span', { class: 'metric' }, `💬 ${fmtCount(m.comments)}`));
  }
  return bits.length ? h('div', { class: 'reactions' }, bits) : null;
}

function renderMedia(item) {
  if (isHttp(item.embed) && item.embed.startsWith('https://')) return renderEmbed(item);
  const list = (item.media ?? []).slice(0, 9);
  if (!list.length) return null;
  const n = list.length;
  const cols = n === 1 ? 1 : n === 2 || n === 4 ? 2 : 3;
  const grid = h('div', { class: `grid g${cols}` });
  const images = list.filter((m) => m.kind === 'image' && (m.file || m.thumb));
  list.forEach((m) => grid.append(renderTile(item, m, images.indexOf(m), n === 1)));
  return grid;
}

/** 摸鱼模式下触屏第一次点只"揭开"，返回 true 表示这次点击已被消费。 */
function stealthGate(el) {
  if (!settings.stealth || canHover || el.classList.contains('peek')) return false;
  el.classList.add('peek');
  return true;
}

function renderTile(item, m, imageIndex, single) {
  const thumb = m.thumb ? mediaUrl(m.thumb) : m.kind === 'image' && m.file ? mediaUrl(m.file) : null;
  const tile = h('div', { class: `tile kind-${m.kind}` });
  if (single && thumb) {
    const ar = m.w && m.h ? m.w / m.h : m.kind === 'image' ? 1 : 16 / 9;
    const shown = Math.min(2, Math.max(0.75, ar));
    tile.classList.add('single', shown >= 1 ? 'landscape' : 'portrait');
    tile.style.aspectRatio = String(shown);
  }
  if (thumb) {
    const img = h('img', { src: thumb, loading: 'lazy', decoding: 'async', alt: '', draggable: 'false' });
    if (m.w && m.h) {
      img.width = m.w;
      img.height = m.h;
    }
    img.addEventListener('error', () => tile.classList.add('broken'), { once: true });
    tile.append(img);
  } else {
    // 没有本地图（只有外链）：小方块占位，点了外链打开
    tile.classList.add('remote');
    tile.append(h('div', { class: 'tile-ph' }, m.kind === 'image' ? '🖼' : '🎬'));
  }

  if (m.kind === 'image') {
    if (!m.file && !m.thumb) {
      tile.append(h('span', { class: 'badge' }, '外链'));
      tile.addEventListener('click', () => !stealthGate(tile) && isHttp(m.remoteUrl) && window.open(m.remoteUrl, '_blank', 'noopener'));
    } else {
      tile.addEventListener('click', () => !stealthGate(tile) && openLightbox(item, imageIndex));
    }
    return tile;
  }

  if (m.kind === 'animation' && m.file) {
    const v = h('video', {
      muted: true,
      loop: true,
      playsInline: true,
      preload: 'none',
      poster: thumb ?? undefined,
      dataset: { src: mediaUrl(m.file), auto: '1' },
    });
    v.muted = true;
    v.setAttribute('playsinline', '');
    tile.replaceChildren(v, h('span', { class: 'badge' }, 'GIF'));
    tile.addEventListener('click', () => stealthGate(tile));
    mediaIO.observe(v);
    return tile;
  }

  // 视频（或没有本地文件的动图）：封面 + ▶，点击内联播放 / 外链打开
  tile.append(h('span', { class: 'play' }, '▶'));
  if (m.duration) tile.append(h('span', { class: 'badge dur' }, fmtDuration(m.duration)));
  tile.addEventListener('click', function onClick() {
    if (stealthGate(tile)) return;
    if (!m.file) {
      const href = isHttp(m.remoteUrl) ? m.remoteUrl : item.url;
      window.open(href, '_blank', 'noopener');
      return;
    }
    tile.removeEventListener('click', onClick);
    const v = h('video', {
      src: mediaUrl(m.file),
      poster: thumb ?? undefined,
      controls: true,
      autoplay: true,
      playsInline: true,
      muted: true,
      preload: 'auto',
    });
    v.muted = true;
    v.setAttribute('playsinline', '');
    v.addEventListener('volumechange', () => {
      if (settings.stealth && !v.muted) v.muted = true;
    });
    tile.classList.add('playing', 'peek');
    tile.replaceChildren(v);
    mediaIO.observe(v);
    v.play().catch(() => {});
  });
  return tile;
}

function renderEmbed(item) {
  const cover = (item.media ?? []).find((m) => m.thumb || m.file);
  const wrap = h('div', { class: 'embed tile' });
  if (cover) wrap.append(h('img', { src: mediaUrl(cover.thumb || cover.file), loading: 'lazy', decoding: 'async', alt: '' }));
  else wrap.append(h('div', { class: 'tile-ph' }, '📺'));
  wrap.append(h('span', { class: 'play big' }, '▶'), h('span', { class: 'badge' }, '点击播放'));
  const dur = cover?.duration;
  if (dur) wrap.append(h('span', { class: 'badge dur' }, fmtDuration(dur)));
  wrap.addEventListener('click', function onClick() {
    if (stealthGate(wrap)) return;
    wrap.removeEventListener('click', onClick);
    wrap.classList.add('playing', 'peek');
    wrap.replaceChildren(
      h('iframe', {
        src: item.embed,
        allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media',
        allowfullscreen: true,
        referrerpolicy: 'strict-origin-when-cross-origin',
        scrolling: 'no',
        frameborder: '0',
        title: item.title || '视频',
      }),
    );
  });
  return wrap;
}

function renderActions(item, card) {
  const up = h('button', { type: 'button', class: 'act act-up', onclick: () => sendFeedback(item, card, item.feedback.up ? 'clear' : 'up') });
  const down = h('button', { type: 'button', class: 'act act-down', onclick: () => sendFeedback(item, card, item.feedback.down ? 'clear' : 'down') });
  const fav = h('button', { type: 'button', class: 'act act-fav', onclick: () => sendFeedback(item, card, item.feedback.fav ? 'unfav' : 'fav') });
  const link = h('a', { class: 'act act-link', href: item.url, target: '_blank', rel: 'noopener noreferrer' }, '原帖 ↗');
  const row = h('div', { class: 'actions' }, up, down, fav, link);
  paintActions(item, row);
  return row;
}

function paintActions(item, row) {
  const f = item.feedback ?? { up: false, down: false, fav: false };
  const set = (sel, on, label) => {
    const b = $(sel, row);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.textContent = label;
  };
  set('.act-up', f.up, '😂 好笑');
  set('.act-down', f.down, '😑 不好笑');
  set('.act-fav', f.fav, f.fav ? '★ 已收藏' : '☆ 收藏');
}

async function sendFeedback(item, card, action) {
  const prev = { ...item.feedback };
  const f = item.feedback;
  if (action === 'up') Object.assign(f, { up: true, down: false });
  else if (action === 'down') Object.assign(f, { up: false, down: true });
  else if (action === 'clear') Object.assign(f, { up: false, down: false });
  else if (action === 'fav') f.fav = true;
  else if (action === 'unfav') f.fav = false;
  const row = $('.actions', card);
  paintActions(item, row);
  try {
    await api('api/feedback', { method: 'POST', body: { id: item.id, action } });
  } catch (err) {
    item.feedback = prev;
    paintActions(item, row);
    if (!(err instanceof AuthError)) toast(`操作失败：${err.message}`);
  }
}

// ---------------------------------------------------------------- 动图自动播放

const mediaIO = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const v = /** @type {HTMLVideoElement} */ (e.target);
      v.dataset.visible = e.isIntersecting ? '1' : '';
      if (!e.isIntersecting) v.pause();
      else if (v.dataset.auto && !boss.on) playAnimation(v);
    }
  },
  { threshold: 0.5 },
);

function playAnimation(v) {
  if (!v.src) v.src = v.dataset.src;
  v.muted = true;
  v.play().catch(() => {});
}

// ---------------------------------------------------------------- 已读追踪（≥60% 可见且持续 1.2 s）

const seenTimers = new Map();
const pendingSeen = new Set();

const seenIO = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const id = e.target.dataset.id;
      const item = state.items.get(id);
      if (!item || item.seen) continue;
      const vh = e.rootBounds?.height ?? innerHeight;
      const visible = e.isIntersecting && (e.intersectionRatio >= 0.6 || e.intersectionRect.height >= vh * 0.6);
      if (visible && !seenTimers.has(id)) {
        seenTimers.set(id, setTimeout(() => {
          seenTimers.delete(id);
          if (!boss.on && document.visibilityState === 'visible') markSeen(item);
        }, 1200));
      } else if (!visible && seenTimers.has(id)) {
        clearTimeout(seenTimers.get(id));
        seenTimers.delete(id);
      }
    }
  },
  { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] },
);

function markSeen(item) {
  if (item.seen) return;
  item.seen = true;
  pendingSeen.add(item.id);
  const ch = state.channels.find((c) => c.source === item.source && c.channel === item.channel);
  if (ch && ch.unseen > 0) {
    ch.unseen--;
    renderChips();
  }
}

async function flushSeen() {
  if (!pendingSeen.size) return;
  const ids = [...pendingSeen];
  pendingSeen.clear();
  try {
    await api('api/seen', { method: 'POST', body: { ids } });
  } catch {
    for (const id of ids) pendingSeen.add(id);
  }
}

function beaconSeen() {
  if (!pendingSeen.size) return;
  const blob = new Blob([JSON.stringify({ ids: [...pendingSeen] })], { type: 'application/json' });
  if (navigator.sendBeacon('api/seen', blob)) pendingSeen.clear();
}

setInterval(flushSeen, 3000);
addEventListener('pagehide', beaconSeen);
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && beaconSeen());

// ---------------------------------------------------------------- 信息流加载

const EMPTY_TEXT = {
  best: '精选都看完啦 🎉 去「最新」逛逛，或者等下一波',
  latest: '还没有内容',
  fav: '还没有收藏，看到好笑的点 ☆ 收藏',
};

function setStatus(text, retry = false) {
  els.status.replaceChildren(retry ? h('button', { type: 'button', class: 'link-btn', onclick: () => loadMore() }, text) : text);
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  const gen = state.gen;
  setStatus('加载中…');
  try {
    const params = new URLSearchParams({ tab: state.tab, limit: '20' });
    if (state.source) params.set('source', state.source);
    if (state.channel) params.set('channel', state.channel);
    if (settings.nsfw) params.set('nsfw', '1');
    if (state.cursor) params.set('cursor', state.cursor);
    const data = await api(`api/feed?${params}`);
    if (gen !== state.gen) return;
    const frag = document.createDocumentFragment();
    const added = [];
    for (const item of data.items) {
      if (state.items.has(item.id)) continue;
      item.feedback ??= { up: false, down: false, fav: false };
      state.items.set(item.id, item);
      const card = renderCard(item);
      frag.append(card);
      added.push(card);
    }
    els.feed.append(frag);
    for (const card of added) seenIO.observe(card);
    state.cursor = data.nextCursor;
    state.done = !data.nextCursor;
    setStatus(state.done ? (state.items.size ? '— 没有更多了 —' : EMPTY_TEXT[state.tab]) : '');
  } catch (err) {
    if (gen !== state.gen || err instanceof AuthError) return;
    setStatus(`加载失败（${err.message}），点此重试`, true);
  } finally {
    if (gen === state.gen) state.loading = false;
  }
  // 一屏没填满时哨兵不会再次触发，主动补一页
  if (gen === state.gen && !state.done && els.sentinel.getBoundingClientRect().top < innerHeight + 800) loadMore();
}

function resetFeed() {
  state.gen++;
  state.cursor = null;
  state.done = false;
  state.loading = false;
  state.items.clear();
  for (const t of seenTimers.values()) clearTimeout(t);
  seenTimers.clear();
  seenIO.disconnect();
  mediaIO.disconnect();
  els.feed.replaceChildren();
  loadMore();
}

new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && loadMore(), { rootMargin: '0px 0px 800px 0px' }).observe(
  els.sentinel,
);

async function loadChannels() {
  try {
    state.channels = await api(`api/channels${settings.nsfw ? '?nsfw=1' : ''}`);
    renderChips();
  } catch {}
}

function renderChips() {
  const chip = (label, active, onclick, count) =>
    h('button', { type: 'button', class: `chip${active ? ' active' : ''}`, onclick }, label, count ? h('span', { class: 'count' }, count > 99 ? '99+' : String(count)) : null);
  const totalUnseen = state.channels.reduce((s, c) => s + c.unseen, 0);
  els.chips.replaceChildren(
    chip('全部', !state.source, () => selectChannel('', ''), totalUnseen),
    ...state.channels.map((c) =>
      chip(c.channel, state.source === c.source && state.channel === c.channel, () => selectChannel(c.source, c.channel), c.unseen),
    ),
  );
}

function selectChannel(source, channel) {
  if (state.source === source && state.channel === channel && source) [source, channel] = ['', ''];
  state.source = source;
  state.channel = channel;
  renderChips();
  scrollTo(0, 0);
  resetFeed();
}

async function refresh() {
  await flushSeen();
  scrollTo(0, 0);
  resetFeed();
  loadChannels();
}

// ---------------------------------------------------------------- 顶栏 / 设置

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    if (state.tab === tab.dataset.tab) return refresh();
    state.tab = tab.dataset.tab;
    for (const t of document.querySelectorAll('.tab')) {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    }
    scrollTo(0, 0);
    resetFeed();
  });
}

$('#btn-refresh').addEventListener('click', refresh);
$('#btn-boss').addEventListener('click', () => toggleBoss());
$('#btn-settings').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleSettings();
});
document.addEventListener('click', (e) => {
  if (!els.settings.hidden && !els.settings.contains(/** @type {Node} */ (e.target))) toggleSettings(false);
});

function toggleSettings(open = els.settings.hidden) {
  els.settings.hidden = !open;
  $('#btn-settings').setAttribute('aria-expanded', String(open));
  if (open) loadStats();
}

async function loadStats() {
  try {
    const s = await api('api/stats');
    const last = s.lastIngestAt ? relTime(s.lastIngestAt) : '从未';
    $('#stats-line').textContent = `库存 ${s.posts} 条 · 未读 ${s.unseen} · 上次入库 ${last}`;
  } catch {}
}

for (const input of document.querySelectorAll('[data-setting]')) {
  const key = input.dataset.setting;
  input.checked = Boolean(settings[key]);
  input.addEventListener('change', () => {
    settings[key] = input.checked;
    saveSettings();
    applySettings();
    if (key === 'nsfw') {
      resetFeed();
      loadChannels();
    }
  });
}

const XL_ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="2" y="2" width="28" height="28" rx="4" fill="#107c41"/><path d="M10 9h4l2 4.2L18 9h4l-4 7 4 7h-4l-2-4.2-2 4.2h-4l4-7z" fill="#fff"/></svg>',
  );

function applyTitle() {
  const fake = settings.disguise || boss.on;
  const title = fake ? '工作簿1 - Excel' : '乐子收集器';
  if (document.title !== title) document.title = title;
  const href = fake ? XL_ICON : 'icon.svg';
  const old = $('#favicon');
  if (old.getAttribute('href') !== href) {
    // 换新 link 元素比改 href 更能让浏览器立即刷新标签页图标
    const link = h('link', { rel: 'icon', id: 'favicon', href, type: 'image/svg+xml' });
    old.replaceWith(link);
  }
}

function applySettings() {
  document.body.classList.toggle('stealth', settings.stealth);
  if (settings.stealth) for (const v of document.querySelectorAll('video')) v.muted = true;
  applyTitle();
}

$('#btn-logout').addEventListener('click', async () => {
  await fetch('api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  toggleSettings(false);
  showLogin();
});

// ---------------------------------------------------------------- 登录

function showLogin() {
  if (!els.login.hidden) return;
  els.login.hidden = false;
  els.app.hidden = true;
  setTimeout(() => $('#login-password').focus(), 0);
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#login-password');
  const err = $('#login-error');
  err.textContent = '';
  try {
    const res = await fetch('api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: input.value }),
    });
    if (res.status === 204) {
      input.value = '';
      els.login.hidden = true;
      els.app.hidden = false;
      resetFeed();
      loadChannels();
      return;
    }
    err.textContent = res.status === 429 ? '失败次数太多，10 分钟后再试' : res.status === 401 ? '密码不对' : `登录失败（HTTP ${res.status}）`;
  } catch {
    err.textContent = '网络错误';
  }
  input.select();
});

// ---------------------------------------------------------------- 大图浏览

const lb = { list: /** @type {string[]} */ ([]), idx: 0 };

function openLightbox(item, idx) {
  lb.list = (item.media ?? []).filter((m) => m.kind === 'image' && (m.file || m.thumb)).map((m) => mediaUrl(m.file || m.thumb));
  if (!lb.list.length) return;
  lb.idx = Math.max(0, idx);
  els.lightbox.hidden = false;
  document.documentElement.classList.add('lb-open');
  showLightbox();
}

function showLightbox() {
  const n = lb.list.length;
  els.lbImg.src = lb.list[lb.idx];
  $('#lb-count').textContent = n > 1 ? `${lb.idx + 1} / ${n}` : '';
  $('#lb-prev').hidden = lb.idx === 0;
  $('#lb-next').hidden = lb.idx >= n - 1;
}

function stepLightbox(d) {
  const next = lb.idx + d;
  if (next < 0 || next >= lb.list.length) return;
  lb.idx = next;
  showLightbox();
}

function closeLightbox() {
  els.lightbox.hidden = true;
  els.lbImg.removeAttribute('src');
  document.documentElement.classList.remove('lb-open');
}

$('#lb-close').addEventListener('click', closeLightbox);
$('#lb-prev').addEventListener('click', () => stepLightbox(-1));
$('#lb-next').addEventListener('click', () => stepLightbox(1));
els.lightbox.addEventListener('click', (e) => e.target === els.lightbox && closeLightbox());

let touch = null;
els.lightbox.addEventListener('touchstart', (e) => {
  if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}, { passive: true });
els.lightbox.addEventListener('touchend', (e) => {
  if (!touch) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touch.x;
  const dy = t.clientY - touch.y;
  touch = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) stepLightbox(dx < 0 ? 1 : -1);
  else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) closeLightbox();
});

// ---------------------------------------------------------------- 老板键

const boss = { on: false, built: false, scrollY: 0 };

function buildBoss() {
  let seed = 20261127;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const COLS = 'ABCDEFGHIJKLMNOP'.split('');
  const HEAD = ['日期', '部门', '项目编号', '预算(元)', '实际支出', '差异', '完成率', '负责人', 'Q1', 'Q2', 'Q3', 'Q4', '合计', '环比', '备注', ''];
  const DEPTS = ['市场部', '研发部', '财务部', '运营部', '销售一部', '销售二部', '人事部'];
  const PEOPLE = ['张伟', '王芳', '李娜', '刘洋', '陈静', '杨磊', '赵敏', '黄强'];
  const exit = () => toggleBoss(false);

  const thead = h('tr', {}, h('th', { class: 'corner' }), COLS.map((c) => h('th', {}, c)));
  const rows = [h('tr', {}, h('th', {}, '1'), HEAD.map((t) => h('td', { class: 'hd' }, t)))];
  for (let r = 2; r <= 60; r++) {
    const budget = Math.round(20000 + rnd() * 180000);
    const actual = Math.round(budget * (0.7 + rnd() * 0.45));
    const qs = [0, 0, 0, 0].map(() => Math.round(actual * (0.15 + rnd() * 0.2)));
    const cells = [
      `2026/${1 + ((r * 7) % 12)}/${1 + ((r * 13) % 28)}`,
      DEPTS[r % DEPTS.length],
      `PRJ-${String(1000 + r * 37).slice(-4)}`,
      budget.toLocaleString('zh-CN'),
      actual.toLocaleString('zh-CN'),
      (budget - actual).toLocaleString('zh-CN'),
      `${((actual / budget) * 100).toFixed(1)}%`,
      PEOPLE[(r * 3) % PEOPLE.length],
      ...qs.map((q) => q.toLocaleString('zh-CN')),
      qs.reduce((a, b) => a + b, 0).toLocaleString('zh-CN'),
      `${(rnd() * 30 - 10).toFixed(1)}%`,
      r % 9 === 0 ? '待复核' : '',
      '',
    ];
    rows.push(h('tr', {}, h('th', {}, String(r)), cells.map((c, i) => h('td', { class: i >= 3 && i !== 7 && i < 14 ? 'num' : '' }, c))));
  }
  const ribbonTab = (t, active) => h('span', { class: `xl-rtab${active ? ' active' : ''}` }, t);
  const group = (label, ...items) => h('div', { class: 'xl-group' }, h('div', { class: 'xl-group-items' }, items), h('div', { class: 'xl-group-label' }, label));
  const btn = (t) => h('span', { class: 'xl-btn' }, t);

  els.boss.replaceChildren(
    h('div', { class: 'xl' },
      h('div', { class: 'xl-titlebar' },
        h('span', { class: 'xl-logo' }, 'X'),
        h('span', { class: 'xl-autosave' }, '自动保存 ● 关'),
        h('span', { class: 'xl-name' }, '工作簿1 - Excel'),
        h('span', { class: 'xl-search' }, '🔍 搜索'),
        h('button', { type: 'button', class: 'xl-win', onclick: exit, 'aria-label': '返回' }, '—'),
        h('button', { type: 'button', class: 'xl-win', onclick: exit, 'aria-label': '返回' }, '☐'),
        h('button', { type: 'button', class: 'xl-win xl-x', onclick: exit, 'aria-label': '返回' }, '✕'),
      ),
      h('div', { class: 'xl-rtabs' }, ['文件', '开始', '插入', '页面布局', '公式', '数据', '审阅', '视图', '帮助'].map((t, i) => ribbonTab(t, i === 1))),
      h('div', { class: 'xl-ribbon' },
        group('剪贴板', btn('📋 粘贴'), btn('✂'), btn('⎘')),
        group('字体', btn('等线'), btn('11'), btn('𝐁'), btn('𝐼'), btn('U̲')),
        group('对齐方式', btn('≡'), btn('⇥'), btn('合并后居中')),
        group('数字', btn('常规'), btn('%'), btn(',')),
        group('样式', btn('条件格式'), btn('套用表格格式')),
        group('编辑', btn('Σ 求和'), btn('排序和筛选')),
      ),
      h('div', { class: 'xl-formula' }, h('span', { class: 'xl-namebox' }, 'M12'), h('span', { class: 'xl-fx' }, 'fx'), h('span', { class: 'xl-fval' }, '=SUM(I12:L12)')),
      h('div', { class: 'xl-sheet' }, h('table', { class: 'xl-grid' }, h('thead', {}, thead), h('tbody', {}, rows))),
      h('div', { class: 'xl-status' },
        h('span', { class: 'xl-stab active' }, 'Sheet1'),
        h('span', { class: 'xl-stab' }, '汇总'),
        h('span', { class: 'xl-stab' }, '+'),
        h('span', { class: 'xl-ready' }, '就绪'),
        h('span', { class: 'xl-sum' }, '平均值: 86,412.3   计数: 12   求和: 1,036,947'),
      ),
    ),
  );
  boss.built = true;
}

function toggleBoss(on = !boss.on) {
  if (on === boss.on) return;
  if (on) {
    boss.scrollY = scrollY;
    if (!boss.built) buildBoss();
    boss.on = true;
    els.boss.hidden = false;
    document.body.classList.add('boss-on');
    for (const v of document.querySelectorAll('video')) v.pause();
    for (const f of document.querySelectorAll('iframe')) f.closest('.embed')?.replaceWith(renderEmbedFromIframe(f));
  } else {
    boss.on = false;
    els.boss.hidden = true;
    document.body.classList.remove('boss-on');
    scrollTo(0, boss.scrollY);
    for (const v of document.querySelectorAll('video[data-auto]')) if (v.dataset.visible) playAnimation(v);
  }
  applyTitle();
}

/** iframe 里的 B站播放器没法暂停，老板来了直接换回封面。 */
function renderEmbedFromIframe(f) {
  const id = f.closest('.card')?.dataset.id;
  const item = id && state.items.get(id);
  return item ? renderEmbed(item) : h('div');
}

// ---------------------------------------------------------------- 键盘

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    toggleBoss();
    return;
  }
  if (boss.on || els.lightbox.hidden) return;
  if (e.key === 'ArrowLeft') stepLightbox(-1);
  else if (e.key === 'ArrowRight') stepLightbox(1);
});

// ---------------------------------------------------------------- 启动

applySettings();
(async () => {
  try {
    await api('api/me');
  } catch (err) {
    if (err instanceof AuthError) return; // 已切到登录页；其它错误交给信息流的重试提示
  }
  resetFeed();
  loadChannels();
})();
