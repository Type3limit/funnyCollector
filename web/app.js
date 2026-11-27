// 乐子收集器前端：首页短视频式速刷 + 列表流。无框架、无构建；所有地址都是相对路径（部署在 /fun/ 下）。

let p2pPromise = null;
function prefetchMedia(file) {
  if (!file) return;
  p2pPromise ??= import('./p2p.js').catch(() => null);
  p2pPromise.then((mod) => mod?.prefetchMedia?.(file));
}

const $ = (sel, root = document) => root.querySelector(sel);
const SVG_NS = 'http://www.w3.org/2000/svg';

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
  comment: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  external: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'polyline:15 3 21 3 21 9', 'line:10,14,21,3'],
  chevronLeft: ['polyline:15 18 9 12 15 6'],
  chevronRight: ['polyline:9 18 15 12 9 6'],
  check: ['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'polyline:22 4 12 14.01 9 11.01'],
};

function svgIcon(name, { size = 16, fill = 'none' } = {}) {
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

// ---------------------------------------------------------------- 状态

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
  /** @type {Map<string, HTMLElement[]>} */
  actionGroups: new Map(),
  /** @type {Set<string>} */
  sessionSeen: new Set(),
  /** @type {{source: string, channel: string, total: number, unseen: number}[]} */
  channels: [],
};

const swipe = {
  /** @type {{ el: HTMLElement, item: any }[]} */
  slides: [],
  activeIdx: -1,
  /** @type {ReturnType<typeof setTimeout>|null} */
  dwellTimer: null,
  wheelLockUntil: 0,
  /** @type {any|null} */
  sheetItem: null,
};

const els = {
  homeView: $('#home-view'),
  swipeStage: $('#swipe-stage'),
  btnPrevSlide: $('#btn-prev-slide'),
  btnNextSlide: $('#btn-next-slide'),
  swipeCounter: $('#swipe-counter'),
  listView: $('#list-view'),
  feed: $('#feed'),
  status: $('#feed-status'),
  sentinel: $('#sentinel'),
  chipsBar: $('#chips-bar'),
  chips: $('#chips'),
  settings: $('#settings'),
  btnRefresh: $('#btn-refresh'),
  sheet: $('#sheet'),
  sheetTitle: $('#sheet-title'),
  sheetBody: $('#sheet-body'),
  lightbox: $('#lightbox'),
  lbImg: $('#lb-img'),
  boss: $('#boss'),
  toast: $('#toast'),
};

// ---------------------------------------------------------------- API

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

function registerActionGroup(id, groupEl) {
  const list = state.actionGroups.get(id) ?? [];
  list.push(groupEl);
  state.actionGroups.set(id, list);
}

function makeAvatar(channel) {
  return h(
    'div',
    { class: 'avatar', style: { background: `hsl(${hashHue(channel)} 50% 46%)` }, 'aria-hidden': 'true' },
    initial(channel),
  );
}

function makeScoreBadge(ai) {
  const n = Math.min(10, Math.max(0, Math.round(ai?.funny ?? 0)));
  return h('span', { class: `score s${n}` }, `乐子 ${ai?.funny ?? '?'}`);
}

/** 摸鱼模式下触屏第一次点只"揭开"，返回 true 表示这次点击已被消费。 */
function stealthGate(el) {
  if (!settings.stealth || canHover || el.classList.contains('peek')) return false;
  el.classList.add('peek');
  return true;
}

// ---------------------------------------------------------------- 共用互动 / AI / 评论渲染

function renderStats(item) {
  const bits = [];
  for (const r of item.reactions ?? []) bits.push(h('span', { class: 'reaction' }, `${r.emoji} ${fmtCount(r.count)}`));
  const m = item.metrics ?? {};
  if (Number.isFinite(m.rank)) bits.push(h('span', { class: 'metric rank' }, `热榜 #${m.rank}`));
  if (!item.reactions?.length) {
    if (m.views) bits.push(h('span', { class: 'metric' }, `▶ ${fmtCount(m.views)}`));
    if (m.likes) bits.push(h('span', { class: 'metric' }, `赞 ${fmtCount(m.likes)}`));
    if (m.comments) bits.push(h('span', { class: 'metric' }, `评论 ${fmtCount(m.comments)}`));
  }
  return bits.length ? h('div', { class: 'reactions' }, bits) : null;
}

function renderAiLine(ai, { showScore = false } = {}) {
  const tags = (ai?.tags ?? []).slice(0, 5);
  if (!showScore && !ai?.category && !tags.length) return null;
  return h(
    'div',
    { class: 'ai-line' },
    showScore ? makeScoreBadge(ai) : null,
    ai?.category ? h('span', { class: 'cat' }, ai.category) : null,
    tags.map((t) => h('span', { class: 'tag' }, `#${t}`)),
  );
}

function renderExplain(ai, { open = false } = {}) {
  if (!ai?.explain || !ai.explain.trim()) return null;
  return h(
    'details',
    { class: 'explain', open },
    h('summary', {}, '梗解释'),
    h('div', { class: 'explain-body' }, ai.explain),
  );
}

function renderComments(item) {
  if (!Array.isArray(item.comments) || !item.comments.length) return null;
  return h(
    'div',
    { class: 'comments' },
    item.comments.slice(0, 6).map((c) =>
      h(
        'div',
        { class: 'comment' },
        c.author ? h('span', { class: 'c-author' }, `${c.author}：`) : null,
        h('span', { class: 'c-text' }, c.text),
        c.likes ? h('span', { class: 'c-likes' }, ` · ${fmtCount(c.likes)}赞`) : null,
      ),
    ),
  );
}

function renderActions(item) {
  const up = h('button', { type: 'button', class: 'act act-up', onclick: () => sendFeedback(item, item.feedback.up ? 'clear' : 'up') });
  const down = h('button', { type: 'button', class: 'act act-down', onclick: () => sendFeedback(item, item.feedback.down ? 'clear' : 'down') });
  const fav = h('button', { type: 'button', class: 'act act-fav', onclick: () => sendFeedback(item, item.feedback.fav ? 'unfav' : 'fav') });
  const link = h(
    'a',
    {
      class: 'act act-link',
      href: item.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: () => markSeen(item, true),
    },
    svgIcon('external', { size: 15 }),
    '原帖',
  );
  const row = h('div', { class: 'actions' }, up, down, fav, link);
  registerActionGroup(item.id, row);
  paintActionGroup(item, row);
  return row;
}

function paintActionGroup(item, group) {
  const f = item.feedback ?? { up: false, down: false, fav: false };
  const isRail = group.classList.contains('mobile-rail');
  const update = (sel, on, iconName, text, fillOn = false) => {
    const b = $(sel, group);
    if (!b) return;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    const ic = svgIcon(iconName, { size: isRail ? 19 : 15, fill: on && fillOn ? 'currentColor' : 'none' });
    if (isRail) {
      const circle = $('.rail-circle', b);
      const label = $('.rail-label', b);
      if (circle) circle.replaceChildren(ic);
      if (label) label.textContent = text;
    } else {
      b.replaceChildren(ic, text);
    }
  };
  update('.act-up', f.up, 'up', '好笑');
  update('.act-down', f.down, 'down', '一般');
  update('.act-fav', f.fav, 'star', f.fav ? '已藏' : '收藏', true);
}

async function sendFeedback(item, action) {
  markSeen(item, true);
  const prev = { ...item.feedback };
  const f = item.feedback;
  if (action === 'up') Object.assign(f, { up: true, down: false });
  else if (action === 'down') Object.assign(f, { up: false, down: true });
  else if (action === 'clear') Object.assign(f, { up: false, down: false });
  else if (action === 'fav') f.fav = true;
  else if (action === 'unfav') f.fav = false;
  for (const g of state.actionGroups.get(item.id) ?? []) paintActionGroup(item, g);
  try {
    await api('api/feedback', { method: 'POST', body: { id: item.id, action } });
  } catch (err) {
    item.feedback = prev;
    for (const g of state.actionGroups.get(item.id) ?? []) paintActionGroup(item, g);
    toast(`操作失败：${err.message}`);
  }
}

// ---------------------------------------------------------------- 首页：短视频式滑动卡片

function hasSlideMedia(item) {
  return (isHttp(item.embed) && item.embed.startsWith('https://')) || (Array.isArray(item.media) && item.media.length > 0);
}

function renderSlide(item, idx) {
  const nsfw = (item.ai?.nsfw ?? 0) >= 1 || item.sensitive === true;
  const ai = item.ai ?? {};
  const mediaMode = hasSlideMedia(item);
  const slide = h('article', { class: 'slide', dataset: { id: item.id, idx: String(idx) } });
  const card = h('div', { class: `slide-card ${mediaMode ? 'has-media' : 'text-only'}${nsfw ? ' nsfw' : ''}` });

  const stageEl = mediaMode ? renderSlideStageMedia(item) : null;
  const metaBits = [item.author, relTime(item.publishedAt), SOURCE_LABEL[item.source] ?? item.source].filter(Boolean);
  const head = h(
    'header',
    { class: 'slide-head' },
    makeAvatar(item.channel),
    h('div', { class: 'slide-head-info' }, h('span', { class: 'channel' }, item.channel), h('span', { class: 'meta' }, metaBits.join(' · '))),
    makeScoreBadge(ai),
  );

  const title = item.title || ai.summary;
  const text = (item.text ?? '').trim();
  const scroll = h('div', { class: 'slide-scroll' });
  if (title) scroll.append(h('h2', { class: 'slide-title' }, title));
  if (text && text !== title) scroll.append(h('div', { class: 'slide-text' }, text));

  const detailCount = (item.comments?.length ?? 0) + (ai.explain?.trim() ? 1 : 0);
  const hasLongText = text.length > 75 || text.includes('\n');
  if (mediaMode && (hasLongText || detailCount > 0)) {
    scroll.append(
      h('button', { type: 'button', class: 'slide-expand-hint', onclick: () => openSheet(item) }, detailCount ? `展开全文 / 热评 (${detailCount})` : '展开全文'),
    );
  }

  const stats = renderStats(item);
  if (stats) scroll.append(stats);
  const aiLine = renderAiLine(ai, { showScore: false });
  if (aiLine) scroll.append(aiLine);
  const explain = renderExplain(ai);
  if (explain) scroll.append(explain);
  const comments = renderComments(item);
  if (comments) scroll.append(comments);

  const actions = renderActions(item);
  actions.classList.add('slide-actions');

  const pane = h('div', { class: 'slide-pane' }, head, scroll, actions);

  if (mediaMode) {
    const contentWrap = h('div', { class: 'content', style: { display: 'contents' } }, stageEl);
    if (nsfw) {
      card.append(
        h(
          'div',
          { class: 'sens-wrap' },
          stageEl,
          h(
            'button',
            {
              type: 'button',
              class: 'sens-cover',
              onclick: () => card.classList.add('revealed'),
            },
            h('b', {}, '可能不适宜内容'),
            h('span', {}, '轻点查看'),
          ),
        ),
        pane,
        renderMobileRail(item, detailCount),
      );
    } else {
      card.append(contentWrap, pane, renderMobileRail(item, detailCount));
    }
  } else {
    const contentWrap = h('div', { class: 'content', style: { display: 'contents' } }, scroll);
    if (nsfw) {
      card.append(
        head,
        h(
          'div',
          { class: 'sens-wrap' },
          contentWrap,
          h(
            'button',
            {
              type: 'button',
              class: 'sens-cover',
              onclick: () => card.classList.add('revealed'),
            },
            h('b', {}, '可能不适宜内容'),
            h('span', {}, '轻点查看'),
          ),
        ),
        actions,
      );
    } else {
      card.append(head, scroll, actions);
    }
  }

  slide.append(card);
  return slide;
}

function renderMobileRail(item, detailCount) {
  const mkBtn = (cls, label, handler) =>
    h(
      'button',
      { type: 'button', class: `rail-btn ${cls}`, onclick: handler },
      h('span', { class: 'rail-circle' }),
      h('span', { class: 'rail-label' }, label),
    );
  const up = mkBtn('act-up', '好笑', () => sendFeedback(item, item.feedback.up ? 'clear' : 'up'));
  const down = mkBtn('act-down', '一般', () => sendFeedback(item, item.feedback.down ? 'clear' : 'down'));
  const fav = mkBtn('act-fav', '收藏', () => sendFeedback(item, item.feedback.fav ? 'unfav' : 'fav'));
  const commentBtn = h(
    'button',
    { type: 'button', class: 'rail-btn', onclick: () => openSheet(item) },
    h(
      'span',
      { class: 'rail-circle' },
      svgIcon('comment', { size: 19 }),
      detailCount ? h('span', { class: 'rail-badge' }, detailCount > 99 ? '99+' : String(detailCount)) : null,
    ),
    h('span', { class: 'rail-label' }, '详情'),
  );
  const linkBtn = h(
    'a',
    {
      class: 'rail-btn',
      href: item.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: () => markSeen(item, true),
    },
    h('span', { class: 'rail-circle' }, svgIcon('external', { size: 18 })),
    h('span', { class: 'rail-label' }, '原帖'),
  );
  const rail = h('div', { class: 'mobile-rail' }, up, down, fav, commentBtn, linkBtn);
  registerActionGroup(item.id, rail);
  paintActionGroup(item, rail);
  return rail;
}

function renderSlideStageMedia(item) {
  const stage = h('div', { class: 'slide-stage-media' });
  if (isHttp(item.embed) && item.embed.startsWith('https://')) {
    stage.append(renderSlideEmbed(item));
    return stage;
  }
  const list = (item.media ?? []).slice(0, 9);
  if (list.length === 1) {
    stage.append(renderSlideSingleMedia(item, list[0], 0));
    return stage;
  }
  stage.append(renderSlideCarousel(item, list));
  return stage;
}

function makeSlideImg(src, m) {
  const props = {
    class: 'slide-media-item img-pending',
    decoding: 'async',
    alt: '',
    draggable: 'false',
    dataset: { src },
  };
  if (m?.w && m?.h) {
    props.width = m.w;
    props.height = m.h;
  }
  return h('img', props);
}

function hydrateImg(img, priority = 'low') {
  if (!img) return Promise.resolve();
  if (img.dataset.loaded === '1') return Promise.resolve();
  if (img._loadPromise) {
    if (priority === 'high') img.fetchPriority = 'high';
    return img._loadPromise;
  }
  const src = img.dataset.src;
  if (!src) return Promise.resolve();
  img.fetchPriority = priority;
  delete img.dataset.src;
  img._loadPromise = new Promise((resolve) => {
    const finish = (ok) => {
      img.dataset.loaded = '1';
      if (ok) {
        img.classList.remove('img-pending');
        img.classList.add('img-ready');
      }
      resolve();
    };
    img.addEventListener('load', () => finish(true), { once: true });
    img.addEventListener('error', () => finish(false), { once: true });
    img.src = src;
    if (img.complete) finish(img.naturalWidth > 0);
  });
  return img._loadPromise;
}

function hydrateSlide(idx, priority = 'low') {
  const entry = swipe.slides[idx];
  if (!entry?.el) return Promise.resolve();
  const carousel = $('.carousel', entry.el);
  if (carousel) {
    const cur = carousel._curIndex ?? 0;
    const itemEl = carousel.querySelectorAll('.carousel-item')[cur];
    return hydrateImg(itemEl ? $('img.slide-media-item', itemEl) : null, priority);
  }
  return hydrateImg($('img.slide-media-item', entry.el), priority);
}

let preloadToken = 0;
function scheduleSlideHydration(idx) {
  const tok = ++preloadToken;
  const activeDone = hydrateSlide(idx, 'high');
  const firstStep = Promise.race([activeDone, new Promise((r) => setTimeout(r, 300))]);
  firstStep.then(async () => {
    if (tok !== preloadToken || state.tab !== 'home') return;
    const curEl = swipe.slides[idx]?.el;
    const carousel = curEl && $('.carousel', curEl);
    if (carousel) {
      const nextCarouselImg = carousel.querySelectorAll('.carousel-item')[(carousel._curIndex ?? 0) + 1];
      if (nextCarouselImg) hydrateImg($('img.slide-media-item', nextCarouselImg), 'low');
    }
    const nextDone = hydrateSlide(idx + 1, 'low');
    await Promise.race([nextDone, new Promise((r) => setTimeout(r, 800))]);
    if (tok !== preloadToken || state.tab !== 'home') return;
    hydrateSlide(idx + 2, 'low');
  });
}

function renderSlideSingleMedia(item, m, imageIndex) {
  const thumb = m.thumb ? mediaUrl(m.thumb) : m.kind === 'image' && m.file ? mediaUrl(m.file) : null;
  if (!thumb && m.kind === 'image') {
    return h(
      'div',
      {
        class: 'slide-remote-box',
        onclick: () => isHttp(m.remoteUrl) && window.open(m.remoteUrl, '_blank', 'noopener'),
      },
      h('span', {}, '该图片来自外链'),
      h('span', { class: 'slide-remote-btn' }, '打开原图 ↗'),
    );
  }

  const wrap = h('div', { class: 'slide-media-single' });
  if (m.kind === 'image') {
    const img = makeSlideImg(thumb, m);
    img.addEventListener('error', () => wrap.classList.add('broken'), { once: true });
    wrap.append(img);
    wrap.addEventListener('click', () => !stealthGate(wrap) && openLightbox(item, imageIndex));
    return wrap;
  }

  if (m.kind === 'animation' && m.file) {
    const v = h('video', {
      class: 'slide-media-item',
      muted: true,
      loop: true,
      playsInline: true,
      preload: 'none',
      poster: thumb ?? undefined,
      dataset: { src: mediaUrl(m.file), auto: '1', ...(m.remote ? { remote: m.file } : {}) },
    });
    v.muted = true;
    v.setAttribute('playsinline', '');
    wrap.append(v, h('span', { class: 'badge' }, 'GIF'));
    wrap.addEventListener('click', () => stealthGate(wrap));
    return wrap;
  }

  if (thumb) {
    wrap.append(makeSlideImg(thumb, m));
  } else {
    wrap.append(h('div', { class: 'slide-remote-box' }, h('span', {}, '视频内容')));
  }
  wrap.append(h('span', { class: 'play big' }, '▶'));
  if (m.duration) wrap.append(h('span', { class: 'badge dur' }, fmtDuration(m.duration)));
  wrap.addEventListener('click', function onClick() {
    if (stealthGate(wrap)) return;
    if (!m.file) {
      const href = isHttp(m.remoteUrl) ? m.remoteUrl : item.url;
      window.open(href, '_blank', 'noopener');
      return;
    }
    wrap.removeEventListener('click', onClick);
    const v = h('video', {
      class: 'slide-media-item',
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
    wrap.classList.add('playing', 'peek');
    wrap.replaceChildren(v);
    if (m.remote) prefetchMedia(m.file);
    v.play().catch(() => {});
  });
  return wrap;
}

function renderSlideCarousel(item, list) {
  const images = list.filter((m) => m.kind === 'image' && (m.file || m.thumb));
  const track = h('div', { class: 'carousel-track' });
  const itemEls = [];
  for (const m of list) {
    const itemEl = h('div', { class: 'carousel-item' });
    itemEl.append(renderSlideSingleMedia(item, m, images.indexOf(m)));
    track.append(itemEl);
    itemEls.push(itemEl);
  }
  const pill = h('span', { class: 'carousel-pill' }, `1 / ${list.length}`);
  const prevBtn = h('button', { type: 'button', class: 'carousel-nav prev', 'aria-label': '上一张', hidden: true }, svgIcon('chevronLeft', { size: 18 }));
  const nextBtn = h('button', { type: 'button', class: 'carousel-nav next', 'aria-label': '下一张', hidden: list.length <= 1 }, svgIcon('chevronRight', { size: 18 }));

  let cur = 0;
  const carousel = h('div', { class: 'carousel' }, track, pill, prevBtn, nextBtn);
  carousel._curIndex = 0;

  const hydrateCarouselAt = (idx) => {
    const curEl = itemEls[idx];
    const nextEl = itemEls[idx + 1];
    if (curEl) hydrateImg($('img.slide-media-item', curEl), 'high');
    if (nextEl) hydrateImg($('img.slide-media-item', nextEl), 'low');
  };

  const syncCarousel = () => {
    const w = track.clientWidth || 1;
    cur = Math.min(list.length - 1, Math.max(0, Math.round(track.scrollLeft / w)));
    carousel._curIndex = cur;
    pill.textContent = `${cur + 1} / ${list.length}`;
    prevBtn.hidden = cur === 0;
    nextBtn.hidden = cur >= list.length - 1;
    hydrateCarouselAt(cur);
  };
  const goTo = (nextIdx) => {
    const clamped = Math.min(list.length - 1, Math.max(0, nextIdx));
    hydrateCarouselAt(clamped);
    track.scrollTo({ left: clamped * track.clientWidth, behavior: 'smooth' });
  };
  track.addEventListener('scroll', syncCarousel, { passive: true });
  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goTo(cur - 1);
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goTo(cur + 1);
  });

  carousel._goCarousel = (d) => goTo(cur + d);
  return carousel;
}

function renderSlideEmbed(item) {
  const cover = (item.media ?? []).find((m) => m.thumb || m.file);
  const wrap = h('div', { class: 'slide-embed' });
  if (cover) {
    wrap.append(makeSlideImg(mediaUrl(cover.thumb || cover.file), cover));
  } else {
    wrap.append(h('div', { class: 'slide-remote-box' }, h('span', {}, '视频播放')));
  }
  wrap.append(h('span', { class: 'play big' }, '▶'), h('span', { class: 'badge' }, '点击播放'));
  if (cover?.duration) wrap.append(h('span', { class: 'badge dur' }, fmtDuration(cover.duration)));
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

function renderEndSlide(empty) {
  const slide = h('div', { class: 'slide slide-end', dataset: { idx: String(swipe.slides.length) } });
  slide.append(
    h(
      'div',
      { class: 'slide-empty-card' },
      h('div', { class: 'slide-empty-icon' }, svgIcon('check', { size: 24 })),
      h('h3', { class: 'slide-empty-title' }, empty ? '首页暂无未读乐子' : '这一波都刷完啦'),
      h('p', { class: 'slide-empty-desc' }, '看过的段子已自动归档，不会在首页重复出现。'),
      h(
        'div',
        { class: 'slide-empty-btns' },
        h('button', { type: 'button', class: 'btn-primary', onclick: () => refresh() }, '刷新看看新段子'),
        h('button', { type: 'button', class: 'btn-secondary', onclick: () => switchTab('latest') }, '去「最新」逛逛'),
      ),
    ),
  );
  return slide;
}

// ---------------------------------------------------------------- 列表流卡片（精选 / 最新 / 收藏）

function renderCard(item) {
  const nsfw = (item.ai?.nsfw ?? 0) >= 1 || item.sensitive === true;
  const ai = item.ai ?? {};
  const card = h('article', { class: `card${nsfw ? ' nsfw' : ''}`, dataset: { id: item.id } });
  const metaBits = [item.author, relTime(item.publishedAt), SOURCE_LABEL[item.source] ?? item.source].filter(Boolean);
  const head = h(
    'header',
    { class: 'card-head' },
    h('div', { class: 'card-head-left' }, h('span', { class: 'channel' }, item.channel), h('span', { class: 'meta' }, metaBits.join(' · '))),
    makeScoreBadge(ai),
  );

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

  const main = h('div', { class: 'card-main' }, head, body);
  const extras = renderStats(item);
  if (extras) main.append(extras);
  const aiLine = renderAiLine(ai, { showScore: false });
  if (aiLine) main.append(aiLine);
  const explain = renderExplain(ai);
  if (explain) main.append(explain);
  const comments = renderComments(item);
  if (comments) main.append(comments);
  main.append(renderActions(item));

  card.append(makeAvatar(item.channel), main);
  return card;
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
    const ar = m.w && m.h ? m.w / m.h : m.kind === 'image' ? 1 : 16 / 9;
    const shown = Math.min(2, Math.max(0.75, ar));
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
    tile.addEventListener('click', () => stealthGate(tile));
    mediaIO.observe(v);
    return tile;
  }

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
    if (m.remote) prefetchMedia(m.file);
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

// ---------------------------------------------------------------- 动图与滑动媒体控制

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
  if (!v.src && v.dataset.src) v.src = v.dataset.src;
  if (v.dataset.remote) prefetchMedia(v.dataset.remote);
  v.muted = true;
  v.play().catch(() => {});
}

function stopSlideMedia(entry) {
  if (!entry?.el) return;
  for (const v of entry.el.querySelectorAll('video')) v.pause();
  for (const f of entry.el.querySelectorAll('iframe')) {
    const wrap = f.closest('.slide-embed');
    if (wrap && entry.item) wrap.replaceWith(renderSlideEmbed(entry.item));
  }
}

function startSlideMedia(entry) {
  if (!entry?.el || boss.on) return;
  for (const v of entry.el.querySelectorAll('video[data-auto]')) playAnimation(v);
}

function prefetchAdjacentSlides(idx) {
  for (let i = idx; i <= idx + 2 && i < swipe.slides.length; i++) {
    const item = swipe.slides[i]?.item;
    if (!item) continue;
    for (const m of item.media ?? []) {
      if (m.remote && m.file) prefetchMedia(m.file);
    }
  }
}

// ---------------------------------------------------------------- 已读追踪（刷过/看过永不重复回首页）

const seenTimers = new Map();
const pendingSeen = new Set();
let flushTimer = null;

const seenIO = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const id = e.target.dataset.id;
      const item = state.items.get(id);
      if (!item || item.seen) continue;
      const vh = e.rootBounds?.height ?? innerHeight;
      const visible = e.isIntersecting && (e.intersectionRatio >= 0.6 || e.intersectionRect.height >= vh * 0.6);
      if (visible && !seenTimers.has(id)) {
        seenTimers.set(
          id,
          setTimeout(() => {
            seenTimers.delete(id);
            if (!boss.on && document.visibilityState === 'visible') markSeen(item);
          }, 1200),
        );
      } else if (!visible && seenTimers.has(id)) {
        clearTimeout(seenTimers.get(id));
        seenTimers.delete(id);
      }
    }
  },
  { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] },
);

const slideIO = new IntersectionObserver(
  (entries) => {
    if (state.tab !== 'home') return;
    let bestEntry = null;
    for (const e of entries) {
      if (e.isIntersecting && e.intersectionRatio >= 0.55) {
        if (!bestEntry || e.intersectionRatio > bestEntry.intersectionRatio) bestEntry = e;
      }
    }
    if (!bestEntry) return;
    const idx = Number(bestEntry.target.dataset.idx);
    if (Number.isFinite(idx) && idx !== swipe.activeIdx) activateSlide(idx);
  },
  { root: els.swipeStage, threshold: [0.55, 0.75] },
);

function activateSlide(idx) {
  const prevIdx = swipe.activeIdx;
  if (prevIdx >= 0 && prevIdx !== idx) {
    const prev = swipe.slides[prevIdx];
    stopSlideMedia(prev);
    if (prev?.item) markSeen(prev.item, true);
  }
  clearTimeout(swipe.dwellTimer);
  swipe.dwellTimer = null;
  swipe.activeIdx = idx;
  if (!els.sheet.hidden) closeSheet();
  updateSwipeNav();

  const cur = swipe.slides[idx];
  if (cur?.item) {
    scheduleSlideHydration(idx);
    startSlideMedia(cur);
    prefetchAdjacentSlides(idx);
    if (!cur.item.seen) {
      swipe.dwellTimer = setTimeout(() => {
        swipe.dwellTimer = null;
        if (!boss.on && document.visibilityState === 'visible' && state.tab === 'home') {
          markSeen(cur.item, true);
        }
      }, 900);
    }
    if (!state.done && !state.loading && idx >= swipe.slides.length - 4) {
      loadMore();
    }
  }
}

function updateSwipeNav() {
  const postCount = swipe.slides.filter((s) => s.item).length;
  const totalSlides = swipe.slides.length;
  if (!totalSlides || swipe.activeIdx < 0) {
    els.swipeCounter.textContent = '0 / 0';
    els.btnPrevSlide.disabled = true;
    els.btnNextSlide.disabled = true;
    return;
  }
  const curIsEnd = !swipe.slides[swipe.activeIdx]?.item;
  const shownPos = curIsEnd ? postCount : Math.min(postCount, swipe.activeIdx + 1);
  els.swipeCounter.textContent = `${shownPos} / ${postCount}${state.done ? '' : '+'}`;
  els.btnPrevSlide.disabled = swipe.activeIdx <= 0;
  els.btnNextSlide.disabled = swipe.activeIdx >= totalSlides - 1;
}

function scrollToSlide(idx) {
  if (!swipe.slides.length) return;
  const next = Math.min(swipe.slides.length - 1, Math.max(0, idx));
  const entry = swipe.slides[next];
  if (!entry?.el) return;
  entry.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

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

// ---------------------------------------------------------------- 移动端详情与热评抽屉

function openSheet(item) {
  swipe.sheetItem = item;
  markSeen(item, true);
  const ai = item.ai ?? {};
  const metaBits = [item.channel, item.author, relTime(item.publishedAt), SOURCE_LABEL[item.source] ?? item.source].filter(Boolean);
  els.sheetTitle.textContent = metaBits.slice(0, 2).join(' · ') || '详情与热评';

  const body = [];
  const title = item.title || ai.summary;
  if (title) body.push(h('div', { class: 'title' }, title));
  const text = (item.text ?? '').trim();
  if (text && text !== title) body.push(h('div', { class: 'text' }, text));
  const stats = renderStats(item);
  if (stats) body.push(stats);
  const aiLine = renderAiLine(ai, { showScore: true });
  if (aiLine) body.push(aiLine);
  const explain = renderExplain(ai, { open: true });
  if (explain) body.push(explain);
  const comments = renderComments(item);
  if (comments) body.push(comments);
  body.push(renderActions(item));

  els.sheetBody.replaceChildren(...body);
  els.sheet.hidden = false;
}

function closeSheet() {
  els.sheet.hidden = true;
  swipe.sheetItem = null;
  els.sheetBody.replaceChildren();
}

$('#sheet-backdrop').addEventListener('click', closeSheet);
$('#sheet-close').addEventListener('click', closeSheet);

// ---------------------------------------------------------------- 信息流加载

const EMPTY_TEXT = {
  best: '精选都看完啦，去「最新」逛逛，或者等下一波',
  latest: '还没有内容',
  fav: '还没有收藏，看到好笑的点收藏',
};

function setStatus(text, retry = false) {
  els.status.replaceChildren(retry ? h('button', { type: 'button', class: 'link-btn', onclick: () => loadMore() }, text) : text);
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

function showHomeLoading() {
  if (swipe.slides.length) return;
  els.swipeStage.replaceChildren(
    h(
      'div',
      { class: 'slide slide-status' },
      h(
        'div',
        { class: 'slide-empty-card slide-loading' },
        h('div', { class: 'slide-spinner', 'aria-hidden': 'true' }),
        h('span', {}, '正在加载未读乐子…'),
      ),
    ),
  );
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  const gen = state.gen;
  const isHome = state.tab === 'home';
  if (isHome) showHomeLoading();
  else setStatus('加载中…');
  try {
    const apiTab = isHome ? 'best' : state.tab;
    const pageSize = isHome ? (swipe.slides.length === 0 ? '8' : '12') : '15';
    const params = new URLSearchParams({ tab: apiTab, limit: pageSize });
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
      if (isHome) {
        const idx = swipe.slides.length;
        const slide = renderSlide(item, idx);
        swipe.slides.push({ el: slide, item });
        frag.append(slide);
        added.push(slide);
      } else {
        const card = renderCard(item);
        frag.append(card);
        added.push(card);
      }
    }

    state.cursor = data.nextCursor;
    state.done = !data.nextCursor;

    if (isHome) {
      if (added.length) {
        els.swipeStage.querySelector('.slide-status')?.remove();
        els.swipeStage.append(frag);
        for (const s of added) slideIO.observe(s);
        if (swipe.activeIdx < 0) activateSlide(0);
        else updateSwipeNav();
      }
      if (!added.length && !state.done) {
        state.loading = false;
        return loadMore();
      }
      if (state.done && !els.swipeStage.querySelector('.slide-end')) {
        els.swipeStage.querySelector('.slide-status')?.remove();
        const endEl = renderEndSlide(swipe.slides.length === 0);
        swipe.slides.push({ el: endEl, item: null });
        els.swipeStage.append(endEl);
        slideIO.observe(endEl);
        if (swipe.activeIdx < 0) activateSlide(0);
        else updateSwipeNav();
      }
    } else {
      els.feed.append(frag);
      for (const card of added) seenIO.observe(card);
      setStatus(state.done ? (state.items.size ? '— 没有更多了 —' : EMPTY_TEXT[state.tab]) : '');
    }
  } catch (err) {
    if (gen !== state.gen) return;
    if (isHome) {
      if (!swipe.slides.length) {
        els.swipeStage.replaceChildren(
          h(
            'div',
            { class: 'slide slide-status' },
            h(
              'div',
              { class: 'slide-empty-card' },
              h('h3', { class: 'slide-empty-title' }, '加载失败'),
              h('p', { class: 'slide-empty-desc' }, err.message),
              h('button', { type: 'button', class: 'btn-primary', onclick: () => loadMore() }, '点此重试'),
            ),
          ),
        );
      } else {
        toast(`加载失败：${err.message}`);
      }
    } else {
      setStatus(`加载失败（${err.message}），点此重试`, true);
    }
  } finally {
    if (gen === state.gen) state.loading = false;
  }

  if (!isHome && gen === state.gen && !state.done && els.sentinel.getBoundingClientRect().top < innerHeight + 800) {
    loadMore();
  }
}

function resetFeed({ flushFirst = false } = {}) {
  const gen = ++state.gen;
  state.cursor = null;
  state.done = false;
  state.loading = false;
  state.items.clear();
  state.actionGroups.clear();
  for (const t of seenTimers.values()) clearTimeout(t);
  seenTimers.clear();
  clearTimeout(swipe.dwellTimer);
  swipe.dwellTimer = null;
  swipe.slides = [];
  swipe.activeIdx = -1;
  closeSheet();
  seenIO.disconnect();
  slideIO.disconnect();
  mediaIO.disconnect();
  cleanupContainerMedia(els.feed);
  cleanupContainerMedia(els.swipeStage);
  els.feed.replaceChildren();
  els.swipeStage.replaceChildren();
  els.swipeStage.scrollTop = 0;
  updateSwipeNav();

  if (flushFirst && pendingSeen.size) {
    if (state.tab === 'home') showHomeLoading();
    else setStatus('加载中…');
    flushSeen(3500).then(() => {
      if (gen === state.gen) loadMore();
    });
  } else {
    loadMore();
  }
}

new IntersectionObserver((entries) => state.tab !== 'home' && entries.some((e) => e.isIntersecting) && loadMore(), {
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
  document.documentElement.classList.toggle('mode-home', isHome);
  document.body.classList.toggle('mode-home', isHome);
  els.homeView.hidden = !isHome;
  els.listView.hidden = isHome;
  els.chipsBar.hidden = isHome;
  for (const t of document.querySelectorAll('.tab')) {
    const on = t.dataset.tab === state.tab;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  }
}

function switchTab(nextTab) {
  if (state.tab === nextTab) return refresh();
  if (state.tab === 'home' && swipe.activeIdx >= 0) {
    const cur = swipe.slides[swipe.activeIdx];
    stopSlideMedia(cur);
    if (cur?.item) markSeen(cur.item, true);
  }
  state.tab = nextTab;
  applyViewMode();
  scrollTo(0, 0);
  resetFeed({ flushFirst: true });
  if (nextTab !== 'home') loadChannels();
}

function refresh() {
  els.btnRefresh.classList.add('spinning');
  if (state.tab === 'home' && swipe.activeIdx >= 0) {
    const cur = swipe.slides[swipe.activeIdx];
    stopSlideMedia(cur);
    if (cur?.item) markSeen(cur.item, true);
  }
  scrollTo(0, 0);
  resetFeed({ flushFirst: true });
  if (state.tab !== 'home') loadChannels();
  setTimeout(() => els.btnRefresh.classList.remove('spinning'), 450);
}

// ---------------------------------------------------------------- 首页交互控制（滚轮 & 上下按钮）

els.btnPrevSlide.addEventListener('click', () => scrollToSlide(swipe.activeIdx - 1));
els.btnNextSlide.addEventListener('click', () => scrollToSlide(swipe.activeIdx + 1));

els.swipeStage.addEventListener(
  'wheel',
  (e) => {
    if (state.tab !== 'home' || e.ctrlKey || !els.lightbox.hidden || !els.sheet.hidden || boss.on) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (Math.abs(e.deltaY) < 12) return;

    const sc = e.target instanceof Element ? e.target.closest('.slide-scroll') : null;
    if (sc && sc.scrollHeight > sc.clientHeight + 2) {
      if (e.deltaY > 0 && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2) return;
      if (e.deltaY < 0 && sc.scrollTop > 2) return;
    }

    e.preventDefault();
    const now = Date.now();
    if (now < swipe.wheelLockUntil) return;
    swipe.wheelLockUntil = now + 380;
    scrollToSlide(swipe.activeIdx + (e.deltaY > 0 ? 1 : -1));
  },
  { passive: false },
);

// ---------------------------------------------------------------- 顶栏 / 设置

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
}

els.btnRefresh.addEventListener('click', refresh);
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

// ---------------------------------------------------------------- 大图浏览

const lb = { list: /** @type {string[]} */ ([]), idx: 0 };
function openLightbox(item, idx) {
  markSeen(item, true);
  lb.list = (item.media ?? []).filter((m) => m.kind === 'image' && (m.file || m.thumb)).map((m) => mediaUrl(m.file || m.thumb));
  for (const m of item.media ?? []) if (m.remote && m.file) prefetchMedia(m.file);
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
els.lightbox.addEventListener(
  'touchstart',
  (e) => {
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
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) stepLightbox(dx < 0 ? 1 : -1);
  else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) closeLightbox();
});

// ---------------------------------------------------------------- 老板键

const boss = { on: false, built: false, scrollY: 0, stageScrollTop: 0 };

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

function toggleBoss(on = !boss.on) {
  if (on === boss.on) return;
  if (on) {
    boss.scrollY = scrollY;
    boss.stageScrollTop = els.swipeStage.scrollTop;
    if (!boss.built) buildBoss();
    boss.on = true;
    els.boss.hidden = false;
    document.body.classList.add('boss-on');
    for (const v of document.querySelectorAll('video')) v.pause();
    for (const f of document.querySelectorAll('iframe')) {
      const box = f.closest('.slide-embed, .embed');
      box?.replaceWith(renderEmbedFromIframe(f));
    }
  } else {
    boss.on = false;
    els.boss.hidden = true;
    document.body.classList.remove('boss-on');
    if (state.tab === 'home') {
      els.swipeStage.scrollTop = boss.stageScrollTop;
      hydrateSlide(swipe.activeIdx, 'high');
      startSlideMedia(swipe.slides[swipe.activeIdx]);
    } else {
      scrollTo(0, boss.scrollY);
      for (const v of els.feed.querySelectorAll('video[data-auto]')) if (v.dataset.visible) playAnimation(v);
    }
  }
  applyTitle();
}

/** iframe 里的 B站播放器没法暂停，老板来了直接换回封面。 */
function renderEmbedFromIframe(f) {
  const id = f.closest('[data-id]')?.dataset.id;
  const item = id && state.items.get(id);
  if (!item) return h('div');
  return f.closest('.slide-embed') ? renderSlideEmbed(item) : renderEmbed(item);
}

// ---------------------------------------------------------------- 键盘

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    toggleBoss();
    return;
  }
  if (boss.on) return;
  if (!els.lightbox.hidden) {
    if (e.key === 'ArrowLeft') stepLightbox(-1);
    else if (e.key === 'ArrowRight') stepLightbox(1);
    return;
  }
  if (!els.sheet.hidden || state.tab !== 'home') return;
  const tag = e.target instanceof Element ? e.target.tagName : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J') {
    e.preventDefault();
    scrollToSlide(swipe.activeIdx + 1);
  } else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K') {
    e.preventDefault();
    scrollToSlide(swipe.activeIdx - 1);
  } else if (e.key === ' ' && tag !== 'BUTTON' && tag !== 'A') {
    e.preventDefault();
    scrollToSlide(swipe.activeIdx + 1);
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const curEl = swipe.slides[swipe.activeIdx]?.el;
    const carousel = curEl && $('.carousel', curEl);
    if (carousel?._goCarousel) {
      e.preventDefault();
      carousel._goCarousel(e.key === 'ArrowLeft' ? -1 : 1);
    }
  }
});

// ---------------------------------------------------------------- 启动

applySettings();
applyViewMode();
resetFeed();
setTimeout(() => !state.channels.length && loadChannels(), 2500);

// Service Worker:P2P 媒体分发。不支持/注册失败都不影响普通浏览(回退 HTTPS)。
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
