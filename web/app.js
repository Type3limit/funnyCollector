// 乐子收集器前端：高信息密度信息流 + 首页未读去重 + 统一媒体灯箱 + 安卓返回/双击退出保护

const $ = (sel, root = document) => root.querySelector(sel);
const SVG_NS = 'http://www.w3.org/2000/svg';

let p2pPromise = null;
function prefetchMedia(file) {
  if (!file) return;
  p2pPromise ??= import('./p2p.js').catch(() => null);
  p2pPromise.then((mod) => mod?.prefetchMedia?.(file));
}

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

const ICONS = {
  up: ['M7 10v12', 'M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z'],
  down: ['M17 14V2', 'M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z'],
  star: ['polygon:12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'],
  external: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'polyline:15 3 21 3 21 9', 'line:10,14,21,3'],
};

function svgIcon(name, { size = 14, fill = 'none' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', fill);
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const spec of ICONS[name] ?? []) {
    if (spec.startsWith('polyline:')) {
      const el = document.createElementNS(SVG_NS, 'polyline');
      el.setAttribute('points', spec.slice(9));
      svg.append(el);
    } else if (spec.startsWith('polygon:')) {
      const el = document.createElementNS(SVG_NS, 'polygon');
      el.setAttribute('points', spec.slice(8));
      svg.append(el);
    } else if (spec.startsWith('line:')) {
      const [x1, y1, x2, y2] = spec.slice(5).split(',');
      const el = document.createElementNS(SVG_NS, 'line');
      el.setAttribute('x1', x1);
      el.setAttribute('y1', y1);
      el.setAttribute('x2', x2);
      el.setAttribute('y2', y2);
      svg.append(el);
    } else {
      const el = document.createElementNS(SVG_NS, 'path');
      el.setAttribute('d', spec);
      svg.append(el);
    }
  }
  return svg;
}

// ---------------------------------------------------------------- 设置

const SETTINGS_KEY = 'fc.settings';
const settings = { stealth: false, disguise: false };
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  for (const key of Object.keys(settings)) if (typeof saved?.[key] === 'boolean') settings[key] = saved[key];
} catch {}
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const canHover = matchMedia('(hover: hover)').matches;

// ---------------------------------------------------------------- 状态与 DOM

const state = {
  tab: 'home',
  source: '',
  channel: '',
  cursor: null,
  loading: false,
  done: false,
  gen: 0,
  /** @type {Map<string, any>} */
  items: new Map(),
  /** @type {Set<string>} */
  sessionSeen: new Set(),
  /** @type {{source: string, channel: string, total: number, unseen: number}[]} */
  channels: [],
};

const els = {
  homeBar: $('#home-bar'),
  btnNextBatch: $('#btn-next-batch'),
  feed: $('#feed'),
  status: $('#feed-status'),
  sentinel: $('#sentinel'),
  chipsBar: $('#chips-bar'),
  chips: $('#chips'),
  settings: $('#settings'),
  btnRefresh: $('#btn-refresh'),
  lightbox: $('#lightbox'),
  lbImg: $('#lb-img'),
  lbVideo: $('#lb-video'),
  boss: $('#boss'),
  toast: $('#toast'),
};

// ---------------------------------------------------------------- 安卓返回键 & 双击退出保护

const nav = {
  guardArmed: false,
  /** @type {('lightbox'|'settings'|'embed'|'boss')[]} */
  stack: [],
  ignorePop: 0,
  lastBackAt: 0,
};

try {
  if (!history.state?.fc) history.replaceState({ fc: 'base' }, '');
} catch {}

function armBackGuard() {
  if (nav.guardArmed) return;
  nav.guardArmed = true;
  try {
    history.pushState({ fc: 'guard' }, '');
  } catch {}
}

function pushOverlayState(kind) {
  armBackGuard();
  if (nav.stack.at(-1) === kind) return;
  nav.stack.push(kind);
  try {
    history.pushState({ fc: 'overlay', kind }, '');
  } catch {}
}

function popOverlayFromUI(kind) {
  const idx = nav.stack.lastIndexOf(kind);
  if (idx === -1) return;
  if (idx === nav.stack.length - 1) {
    nav.stack.pop();
    nav.ignorePop++;
    history.back();
  } else {
    nav.stack.splice(idx, 1);
  }
}

function removeOverlayKind(kind) {
  const idx = nav.stack.lastIndexOf(kind);
  if (idx !== -1) nav.stack.splice(idx, 1);
}

for (const evt of ['pointerdown', 'touchstart', 'keydown', 'wheel']) {
  addEventListener(evt, armBackGuard, { capture: true, passive: true, once: true });
}

// ---------------------------------------------------------------- API & 提示

async function api(path, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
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

const SOURCE_LABEL = { telegram: 'Telegram', bilibili: 'B站', tieba: '贴吧', hotlist: '热榜', jandan: '煎蛋', hupu: '虎扑', douban: '豆瓣', lemmy: 'Lemmy', x: 'X' };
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

/** 摸鱼模式下触屏第一次点只"揭开"，返回 true 表示这次点击已被消费。 */
function stealthGate(el) {
  if (!settings.stealth || canHover || el.classList.contains('peek')) return false;
  el.classList.add('peek');
  return true;
}

// ---------------------------------------------------------------- 信息流卡片（高密度 + 默认展开评论）

function renderCard(item) {
  const nsfw = (item.ai?.nsfw ?? 0) >= 1 || item.sensitive === true;
  const ai = item.ai ?? {};
  const card = h('article', { class: `card${nsfw ? ' nsfw' : ''}`, dataset: { id: item.id } });

  const avatar = h(
    'div',
    { class: 'avatar', style: { background: `hsl(${hashHue(item.channel)} 50% 46%)` }, 'aria-hidden': 'true' },
    initial(item.channel),
  );
  const metaBits = [item.author, relTime(item.publishedAt), SOURCE_LABEL[item.source] ?? item.source].filter(Boolean);
  const head = h(
    'header',
    { class: 'card-head' },
    h(
      'div',
      { class: 'card-head-left' },
      avatar,
      h('div', { class: 'card-meta-line' }, h('span', { class: 'channel' }, item.channel), h('span', { class: 'meta' }, metaBits.join(' · '))),
    ),
    h('span', { class: `score s${Math.min(10, Math.max(0, Math.round(ai.funny ?? 0)))}` }, `乐子 ${ai.funny ?? '?'}`),
  );

  const content = h('div', { class: 'content' });
  const title = item.title || ai.summary;
  if (title) content.append(h('div', { class: 'title' }, title));
  const text = (item.text ?? '').trim();
  if (text && text !== title) {
    const long = text.length > 220 || text.split('\n').length > 7;
    const p = h('div', { class: `text${long ? ' clamp' : ''}` }, text);
    content.append(p);
    if (long) {
      content.append(
        h(
          'button',
          {
            type: 'button',
            class: 'link-btn more',
            onclick: (e) => {
              const open = p.classList.toggle('clamp');
              e.currentTarget.textContent = open ? '展开' : '收起';
            },
          },
          '展开',
        ),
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
      h(
        'button',
        {
          type: 'button',
          class: 'sens-cover',
          onclick: () => card.classList.add('revealed'),
        },
        h('b', {}, '可能不适宜内容'),
        h('span', {}, '点一下查看'),
      ),
    );
  }

  card.append(head, body);

  const metaStrip = renderMetaStrip(item, ai);
  if (metaStrip) card.append(metaStrip);

  if (ai.explain && ai.explain.trim()) {
    card.append(h('details', { class: 'explain' }, h('summary', {}, '梗解释'), h('div', { class: 'explain-body' }, ai.explain)));
  }

  if (Array.isArray(item.comments) && item.comments.length) {
    card.append(
      h(
        'div',
        { class: 'comments' },
        h('div', { class: 'comments-hd' }, `热评 · ${item.comments.length}`),
        item.comments.slice(0, 6).map((c) =>
          h(
            'div',
            { class: 'comment' },
            c.author ? h('span', { class: 'c-author' }, `${c.author}：`) : null,
            h('span', { class: 'c-text' }, c.text),
            c.likes ? h('span', { class: 'c-likes' }, ` · ${fmtCount(c.likes)}赞`) : null,
          ),
        ),
      ),
    );
  }

  card.append(renderActions(item, card));
  return card;
}

function renderMetaStrip(item, ai) {
  const bits = [];
  for (const r of item.reactions ?? []) bits.push(h('span', { class: 'reaction' }, `${r.emoji} ${fmtCount(r.count)}`));
  const m = item.metrics ?? {};
  if (Number.isFinite(m.rank)) bits.push(h('span', { class: 'metric rank' }, `热榜 #${m.rank}`));
  if (!item.reactions?.length) {
    if (m.views) bits.push(h('span', { class: 'metric' }, `▶ ${fmtCount(m.views)}`));
    if (m.likes) bits.push(h('span', { class: 'metric' }, `赞 ${fmtCount(m.likes)}`));
    if (m.comments) bits.push(h('span', { class: 'metric' }, `评 ${fmtCount(m.comments)}`));
  }
  if (ai.category) bits.push(h('span', { class: 'cat' }, ai.category));
  for (const t of (ai.tags ?? []).slice(0, 5)) bits.push(h('span', { class: 'tag' }, `#${t}`));
  return bits.length ? h('div', { class: 'meta-strip' }, bits) : null;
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

function renderTile(item, m, imageIndex, single) {
  const thumb = m.thumb ? mediaUrl(m.thumb) : m.kind === 'image' && m.file ? mediaUrl(m.file) : null;
  const tile = h('div', { class: `tile kind-${m.kind}` });
  if (single && thumb) {
    const ar = m.w && m.h ? m.w / m.h : m.kind === 'image' ? 4 / 3 : 16 / 9;
    const shown = Math.min(2.2, Math.max(0.7, ar));
    tile.classList.add('single', shown >= 1 ? 'landscape' : 'portrait');
    tile.style.aspectRatio = String(shown);
  }
  if (thumb) {
    const prio = state.items.size <= 2 ? 'high' : state.items.size > 4 ? 'low' : 'auto';
    const img = h('img', { src: thumb, loading: 'lazy', decoding: 'async', fetchPriority: prio, alt: '', draggable: 'false' });
    if (m.w && m.h) {
      img.width = m.w;
      img.height = m.h;
    }
    img.addEventListener('error', () => tile.classList.add('broken'), { once: true });
    tile.append(img);
  } else {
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
      dataset: { src: mediaUrl(m.file), auto: '1', ...(m.remote ? { remote: m.file } : {}) },
    });
    v.muted = true;
    v.setAttribute('playsinline', '');
    tile.replaceChildren(v, h('span', { class: 'badge' }, 'GIF'));
    tile.addEventListener('click', () => !stealthGate(tile) && openVideoLightbox(item, m, thumb));
    mediaIO.observe(v);
    return tile;
  }

  tile.append(h('span', { class: 'play' }, '▶'));
  if (m.duration) tile.append(h('span', { class: 'badge dur' }, fmtDuration(m.duration)));
  tile.addEventListener('click', () => {
    if (stealthGate(tile)) return;
    if (!m.file) {
      const href = isHttp(m.remoteUrl) ? m.remoteUrl : item.url;
      window.open(href, '_blank', 'noopener');
      return;
    }
    openVideoLightbox(item, m, thumb);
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
    markSeen(item, true);
    pushOverlayState('embed');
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

function stopAllEmbeds({ fromPop = false } = {}) {
  const embeds = [...document.querySelectorAll('.embed.playing')];
  for (const box of embeds) {
    const f = $('iframe', box);
    if (f) box.replaceWith(renderEmbedFromIframe(f));
  }
  if (!fromPop && embeds.length) popOverlayFromUI('embed');
  else if (fromPop) removeOverlayKind('embed');
}

function renderActions(item, card) {
  const up = h('button', { type: 'button', class: 'act act-up', onclick: () => sendFeedback(item, card, item.feedback.up ? 'clear' : 'up') });
  const down = h('button', { type: 'button', class: 'act act-down', onclick: () => sendFeedback(item, card, item.feedback.down ? 'clear' : 'down') });
  const fav = h('button', { type: 'button', class: 'act act-fav', onclick: () => sendFeedback(item, card, item.feedback.fav ? 'unfav' : 'fav') });
  const link = h(
    'a',
    {
      class: 'act act-link',
      href: item.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: () => markSeen(item, true),
    },
    svgIcon('external', { size: 14 }),
    '原帖',
  );
  const row = h('div', { class: 'actions' }, up, down, fav, link);
  paintActions(item, row);
  return row;
}

function paintActions(item, row) {
  const f = item.feedback ?? { up: false, down: false, fav: false };
  const set = (sel, on, iconName, label, fillOn = false) => {
    const b = $(sel, row);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.replaceChildren(svgIcon(iconName, { size: 14, fill: on && fillOn ? 'currentColor' : 'none' }), label);
  };
  set('.act-up', f.up, 'up', '好笑');
  set('.act-down', f.down, 'down', '一般');
  set('.act-fav', f.fav, 'star', f.fav ? '已藏' : '收藏', true);
}

async function sendFeedback(item, card, action) {
  markSeen(item, true);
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
    toast(`操作失败：${err.message}`);
  }
}

// ---------------------------------------------------------------- 动图自动播放

const mediaIO = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const v = /** @type {HTMLVideoElement} */ (e.target);
      v.dataset.visible = e.isIntersecting ? '1' : '';
      if (!e.isIntersecting) v.pause();
      else if (v.dataset.auto && !boss.on && els.lightbox.hidden) playAnimation(v);
    }
  },
  { threshold: 0.5 },
);

function playAnimation(v) {
  if (!v.src && v.dataset.src) v.src = v.dataset.src;
  if (v.dataset.remote) prefetchMedia(v.dataset.remote);
  v.muted = true;
  v.play().catch(() => {});
}

// ---------------------------------------------------------------- 已读追踪（停留 + 划过立即归档）

const seenTimers = new Map();
const pendingSeen = new Set();
let flushTimer = null;

const seenIO = new IntersectionObserver(
  (entries) => {
    const isUnseenFeed = state.tab === 'home' || state.tab === 'best';
    const dwellMs = state.tab === 'home' ? 900 : 1200;
    for (const e of entries) {
      const id = e.target.dataset.id;
      const item = state.items.get(id);
      if (!item || item.seen) continue;
      const vh = e.rootBounds?.height ?? innerHeight;
      const visible = e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= vh * 0.5);
      if (visible) {
        e.target.dataset.entered = '1';
        if (!seenTimers.has(id)) {
          seenTimers.set(
            id,
            setTimeout(() => {
              seenTimers.delete(id);
              if (!boss.on && document.visibilityState === 'visible') markSeen(item, state.tab === 'home');
            }, dwellMs),
          );
        }
      } else {
        if (seenTimers.has(id)) {
          clearTimeout(seenTimers.get(id));
          seenTimers.delete(id);
        }
        // 首页快速划过新闻/短段子到屏幕上方时，也立刻记为已看，保证不再回流
        if (isUnseenFeed && !e.isIntersecting && e.target.dataset.entered === '1' && e.boundingClientRect.bottom < 90 && !boss.on) {
          markSeen(item, true);
        }
      }
    }
  },
  { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] },
);

function markSeen(item, urgent = false) {
  if (!item) return;
  state.sessionSeen.add(item.id);
  if (item.seen) return;
  item.seen = true;
  pendingSeen.add(item.id);
  const ch = state.channels.find((c) => c.source === item.source && c.channel === item.channel);
  if (ch && ch.unseen > 0) {
    ch.unseen--;
    renderChips();
  }
  if (urgent) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushSeen();
    }, 350);
  }
}

async function flushSeen(timeoutMs = 5000) {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!pendingSeen.size) return;
  const ids = [...pendingSeen];
  pendingSeen.clear();
  try {
    await api('api/seen', { method: 'POST', body: { ids }, timeoutMs });
  } catch {
    for (const id of ids) pendingSeen.add(id);
  }
}

function beaconSeen() {
  if (!pendingSeen.size) return;
  const blob = new Blob([JSON.stringify({ ids: [...pendingSeen] })], { type: 'application/json' });
  if (navigator.sendBeacon('api/seen', blob)) pendingSeen.clear();
}

setInterval(flushSeen, 2500);
addEventListener('pagehide', beaconSeen);
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && beaconSeen());

// ---------------------------------------------------------------- 信息流加载

const EMPTY_TEXT = {
  best: '精选都看完啦，去「最新」逛逛，或者等下一波',
  latest: '还没有内容',
  fav: '还没有收藏，看到好笑的点收藏',
};

function setStatus(text, retry = false) {
  els.status.replaceChildren(retry ? h('button', { type: 'button', class: 'link-btn', onclick: () => loadMore() }, text) : text);
}

function showHomeEmpty() {
  els.status.replaceChildren(
    h(
      'div',
      { class: 'feed-empty' },
      h('h3', { class: 'feed-empty-title' }, '这一波未读乐子都看完了'),
      h('p', { class: 'feed-empty-desc' }, '看过的段子已自动归档，刷新看看新入库内容或去「最新」逛逛。'),
      h(
        'div',
        { class: 'feed-empty-btns' },
        h('button', { type: 'button', class: 'btn-primary', onclick: () => refresh() }, '刷新看看'),
        h('button', { type: 'button', class: 'btn-secondary', onclick: () => switchTab('latest') }, '去「最新」逛逛'),
      ),
    ),
  );
}

function cleanupContainerMedia(root) {
  for (const v of root.querySelectorAll('video')) {
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch {}
  }
  for (const f of root.querySelectorAll('iframe')) {
    try {
      f.src = 'about:blank';
    } catch {}
  }
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  const gen = state.gen;
  const isHome = state.tab === 'home';
  setStatus('加载中…');
  try {
    const apiTab = isHome ? 'best' : state.tab;
    const limit = isHome ? (state.items.size === 0 ? '10' : '15') : '15';
    const params = new URLSearchParams({ tab: apiTab, limit });
    if (!isHome) {
      if (state.source) params.set('source', state.source);
      if (state.channel) params.set('channel', state.channel);
    }
    if (state.cursor) params.set('cursor', state.cursor);
    const data = await api(`api/feed?${params}`);
    if (gen !== state.gen) return;

    const frag = document.createDocumentFragment();
    const added = [];
    for (const item of data.items) {
      if (state.items.has(item.id)) continue;
      if ((isHome || state.tab === 'best') && (item.seen || state.sessionSeen.has(item.id))) continue;
      item.feedback ??= { up: false, down: false, fav: false };
      state.items.set(item.id, item);
      const card = renderCard(item);
      frag.append(card);
      added.push(card);
    }

    state.cursor = data.nextCursor;
    state.done = !data.nextCursor;
    els.feed.append(frag);
    for (const card of added) seenIO.observe(card);

    if (!added.length && !state.done) {
      state.loading = false;
      return loadMore();
    }
    if (state.done && isHome && !state.items.size) showHomeEmpty();
    else if (state.done) setStatus(state.items.size ? '— 没有更多了 —' : EMPTY_TEXT[state.tab]);
    else setStatus('');
  } catch (err) {
    if (gen !== state.gen) return;
    setStatus(`加载失败（${err.message}），点此重试`, true);
  } finally {
    if (gen === state.gen) state.loading = false;
  }

  if (gen === state.gen && !state.done && els.sentinel.getBoundingClientRect().top < innerHeight + 800) {
    loadMore();
  }
}

function resetFeed({ flushFirst = false } = {}) {
  const gen = ++state.gen;
  state.cursor = null;
  state.done = false;
  state.loading = false;
  state.items.clear();
  for (const t of seenTimers.values()) clearTimeout(t);
  seenTimers.clear();
  seenIO.disconnect();
  mediaIO.disconnect();
  cleanupContainerMedia(els.feed);
  removeOverlayKind('embed');
  els.feed.replaceChildren();

  if (flushFirst && pendingSeen.size) {
    setStatus('加载中…');
    flushSeen(3500).then(() => {
      if (gen === state.gen) loadMore();
    });
  } else {
    loadMore();
  }
}

new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && loadMore(), {
  rootMargin: '0px 0px 800px 0px',
}).observe(els.sentinel);

async function loadChannels() {
  try {
    state.channels = await api('api/channels');
    renderChips();
  } catch {}
}

function renderChips() {
  const chip = (label, active, onclick, count) =>
    h(
      'button',
      { type: 'button', class: `chip${active ? ' active' : ''}`, onclick },
      label,
      count ? h('span', { class: 'count' }, count > 99 ? '99+' : String(count)) : null,
    );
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

function applyViewMode() {
  const isHome = state.tab === 'home';
  els.homeBar.hidden = !isHome;
  els.chipsBar.hidden = isHome;
  for (const t of document.querySelectorAll('.tab')) {
    const on = t.dataset.tab === state.tab;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  }
}

function switchTab(nextTab) {
  if (state.tab === nextTab) return refresh();
  state.tab = nextTab;
  applyViewMode();
  scrollTo(0, 0);
  resetFeed({ flushFirst: true });
  if (nextTab !== 'home') loadChannels();
}

function refresh() {
  els.btnRefresh.classList.add('spinning');
  if (state.tab === 'home') {
    for (const card of els.feed.children) {
      if (card.dataset.entered === '1') {
        const item = state.items.get(card.dataset.id);
        if (item) markSeen(item, true);
      }
    }
  }
  scrollTo(0, 0);
  resetFeed({ flushFirst: true });
  if (state.tab !== 'home') loadChannels();
  setTimeout(() => els.btnRefresh.classList.remove('spinning'), 450);
}

// ---------------------------------------------------------------- 顶栏 / 设置

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
}

els.btnRefresh.addEventListener('click', refresh);
els.btnNextBatch.addEventListener('click', refresh);
$('#btn-boss').addEventListener('click', () => toggleBoss());
$('#btn-settings').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleSettings();
});
document.addEventListener('click', (e) => {
  if (!els.settings.hidden && !els.settings.contains(/** @type {Node} */ (e.target))) toggleSettings(false);
});

function toggleSettings(open = els.settings.hidden, { fromPop = false } = {}) {
  if (open === !els.settings.hidden) return;
  els.settings.hidden = !open;
  $('#btn-settings').setAttribute('aria-expanded', String(open));
  if (open) {
    pushOverlayState('settings');
    loadStats();
  } else {
    if (!fromPop) popOverlayFromUI('settings');
    else removeOverlayKind('settings');
  }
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
    const link = h('link', { rel: 'icon', id: 'favicon', href, type: 'image/svg+xml' });
    old.replaceWith(link);
  }
}

function applySettings() {
  document.body.classList.toggle('stealth', settings.stealth);
  if (settings.stealth) for (const v of document.querySelectorAll('video')) v.muted = true;
  applyTitle();
}

// ---------------------------------------------------------------- 统一媒体灯箱（图片 & 视频）

const lb = { mode: 'image', list: /** @type {string[]} */ ([]), idx: 0 };

function openLightbox(item, idx) {
  markSeen(item, true);
  lb.list = (item.media ?? []).filter((m) => m.kind === 'image' && (m.file || m.thumb)).map((m) => mediaUrl(m.file || m.thumb));
  for (const m of item.media ?? []) if (m.remote && m.file) prefetchMedia(m.file);
  if (!lb.list.length) return;
  lb.mode = 'image';
  lb.idx = Math.max(0, idx);
  stopLightboxVideo();
  els.lbVideo.hidden = true;
  els.lbImg.hidden = false;
  for (const v of els.feed.querySelectorAll('video')) v.pause();
  els.lightbox.hidden = false;
  document.documentElement.classList.add('lb-open');
  pushOverlayState('lightbox');
  showLightbox();
}

function openVideoLightbox(item, m, thumb) {
  markSeen(item, true);
  if (m.remote && m.file) prefetchMedia(m.file);
  lb.mode = 'video';
  lb.list = [];
  els.lbImg.hidden = true;
  els.lbImg.removeAttribute('src');
  $('#lb-prev').hidden = true;
  $('#lb-next').hidden = true;
  $('#lb-count').textContent = m.duration ? fmtDuration(m.duration) : '';

  for (const v of els.feed.querySelectorAll('video')) v.pause();

  const v = els.lbVideo;
  v.hidden = false;
  v.poster = thumb ?? '';
  v.loop = m.kind === 'animation';
  v.muted = settings.stealth || m.kind === 'animation';
  v.src = mediaUrl(m.file);
  v.setAttribute('playsinline', '');

  els.lightbox.hidden = false;
  document.documentElement.classList.add('lb-open');
  pushOverlayState('lightbox');
  v.play().catch(() => {});
}

function stopLightboxVideo() {
  const v = els.lbVideo;
  try {
    v.pause();
    v.removeAttribute('src');
    v.removeAttribute('poster');
    v.load();
  } catch {}
}

function showLightbox() {
  const n = lb.list.length;
  els.lbImg.src = lb.list[lb.idx];
  $('#lb-count').textContent = n > 1 ? `${lb.idx + 1} / ${n}` : '';
  $('#lb-prev').hidden = lb.idx === 0;
  $('#lb-next').hidden = lb.idx >= n - 1;
}

function stepLightbox(d) {
  if (lb.mode !== 'image') return;
  const next = lb.idx + d;
  if (next < 0 || next >= lb.list.length) return;
  lb.idx = next;
  showLightbox();
}

function closeLightbox({ fromPop = false } = {}) {
  if (els.lightbox.hidden) return;
  els.lightbox.hidden = true;
  els.lbImg.hidden = true;
  els.lbImg.removeAttribute('src');
  els.lbVideo.hidden = true;
  stopLightboxVideo();
  document.documentElement.classList.remove('lb-open');
  if (!fromPop) popOverlayFromUI('lightbox');
  else removeOverlayKind('lightbox');
  if (!boss.on) {
    for (const v of els.feed.querySelectorAll('video[data-auto]')) if (v.dataset.visible) playAnimation(v);
  }
}

els.lbVideo.addEventListener('volumechange', () => {
  if (settings.stealth && !els.lbVideo.muted) els.lbVideo.muted = true;
});
$('#lb-close').addEventListener('click', () => closeLightbox());
$('#lb-prev').addEventListener('click', () => stepLightbox(-1));
$('#lb-next').addEventListener('click', () => stepLightbox(1));
els.lightbox.addEventListener('click', (e) => {
  if (e.target === els.lightbox || e.target === $('#lb-stage')) closeLightbox();
});

let touch = null;
els.lightbox.addEventListener(
  'touchstart',
  (e) => {
    if (e.target === els.lbVideo) return;
    if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  },
  { passive: true },
);
els.lightbox.addEventListener('touchend', (e) => {
  if (!touch) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touch.x;
  const dy = t.clientY - touch.y;
  touch = null;
  if (lb.mode === 'image' && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) stepLightbox(dx < 0 ? 1 : -1);
  else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) closeLightbox();
});

// ---------------------------------------------------------------- 安卓系统返回键处理

addEventListener('popstate', () => {
  if (nav.ignorePop > 0) {
    nav.ignorePop--;
    return;
  }
  if (!els.lightbox.hidden) {
    closeLightbox({ fromPop: true });
    return;
  }
  if (!els.settings.hidden) {
    toggleSettings(false, { fromPop: true });
    return;
  }
  if ($('.embed.playing')) {
    stopAllEmbeds({ fromPop: true });
    return;
  }
  if (boss.on) {
    toggleBoss(false, { fromPop: true });
    return;
  }

  const now = Date.now();
  if (now - nav.lastBackAt < 2000) {
    nav.lastBackAt = 0;
    nav.guardArmed = false;
    beaconSeen();
    history.back();
    return;
  }
  nav.lastBackAt = now;
  toast('再按一次返回退出页面');
  try {
    history.pushState({ fc: 'guard' }, '');
    nav.guardArmed = true;
  } catch {}
});

// ---------------------------------------------------------------- 老板键

const boss = { on: false, built: false, scrollY: 0 };

function buildBoss() {
  let seed = 20261127;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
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
    h(
      'div',
      { class: 'xl' },
      h(
        'div',
        { class: 'xl-titlebar' },
        h('span', { class: 'xl-logo' }, 'X'),
        h('span', { class: 'xl-autosave' }, '自动保存 ● 关'),
        h('span', { class: 'xl-name' }, '工作簿1 - Excel'),
        h('span', { class: 'xl-search' }, '🔍 搜索'),
        h('button', { type: 'button', class: 'xl-win', onclick: exit, 'aria-label': '返回' }, '—'),
        h('button', { type: 'button', class: 'xl-win', onclick: exit, 'aria-label': '返回' }, '☐'),
        h('button', { type: 'button', class: 'xl-win xl-x', onclick: exit, 'aria-label': '返回' }, '✕'),
      ),
      h('div', { class: 'xl-rtabs' }, ['文件', '开始', '插入', '页面布局', '公式', '数据', '审阅', '视图', '帮助'].map((t, i) => ribbonTab(t, i === 1))),
      h(
        'div',
        { class: 'xl-ribbon' },
        group('剪贴板', btn('📋 粘贴'), btn('✂'), btn('⎘')),
        group('字体', btn('等线'), btn('11'), btn('𝐁'), btn('𝐼'), btn('U̲')),
        group('对齐方式', btn('≡'), btn('⇥'), btn('合并后居中')),
        group('数字', btn('常规'), btn('%'), btn(',')),
        group('样式', btn('条件格式'), btn('套用表格格式')),
        group('编辑', btn('Σ 求和'), btn('排序和筛选')),
      ),
      h('div', { class: 'xl-formula' }, h('span', { class: 'xl-namebox' }, 'M12'), h('span', { class: 'xl-fx' }, 'fx'), h('span', { class: 'xl-fval' }, '=SUM(I12:L12)')),
      h('div', { class: 'xl-sheet' }, h('table', { class: 'xl-grid' }, h('thead', {}, thead), h('tbody', {}, rows))),
      h(
        'div',
        { class: 'xl-status' },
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

function toggleBoss(on = !boss.on, { fromPop = false } = {}) {
  if (on === boss.on) return;
  if (on) {
    boss.scrollY = scrollY;
    if (!boss.built) buildBoss();
    boss.on = true;
    els.boss.hidden = false;
    document.body.classList.add('boss-on');
    for (const v of document.querySelectorAll('video')) v.pause();
    stopAllEmbeds();
    pushOverlayState('boss');
  } else {
    boss.on = false;
    els.boss.hidden = true;
    document.body.classList.remove('boss-on');
    scrollTo(0, boss.scrollY);
    if (!fromPop) popOverlayFromUI('boss');
    else removeOverlayKind('boss');
    if (els.lightbox.hidden) {
      for (const v of els.feed.querySelectorAll('video[data-auto]')) if (v.dataset.visible) playAnimation(v);
    }
  }
  applyTitle();
}

/** iframe 里的 B站播放器没法暂停，老板键或返回时换回封面。 */
function renderEmbedFromIframe(f) {
  const id = f.closest('[data-id]')?.dataset.id;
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
applyViewMode();
resetFeed();
setTimeout(() => !state.channels.length && loadChannels(), 2500);

// Service Worker:P2P 媒体分发。不支持/注册失败都不影响普通浏览(回退 HTTPS)。
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
