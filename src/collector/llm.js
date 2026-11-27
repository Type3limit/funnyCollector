// LLM 判定：单条（图文 / 视频拼图）与纯标题批量（热榜）。OpenAI 兼容接口，只认 JSON 输出。
import { CATEGORIES } from '../shared/post.js';

const TASTE = `你是「乐子收集器」的内容鉴定员。用户是个上班摸鱼看乐子的中文网民，口味是：沙雕、抽象、离谱、梗图、表情包、神评论、阴阳怪气的段子、动物迷惑行为、鬼畜、一本正经的胡说八道、现实里的离谱新闻。
不是乐子的：正经新闻和时政、财经科技资讯、广告推广引流、灾难事故和死亡、刑案、医疗求助、煽情鸡汤、纯美图 / 纯风景、看不出笑点的日常。

请逐项判断：
- funny（0–10 的数字，可带一位小数）：好笑程度，按这些锚点打分——
  0 = 完全不好笑或根本不是乐子（严肃新闻、广告、灾难、正常资讯）；
  2 = 普通内容，勉强有一点点趣味；
  4 = 有点意思，会心一笑；
  6 = 好笑，值得转给朋友看；
  8 = 非常好笑，在工位上憋不住笑出声；
  10 = 神作 / 封神梗，笑到打鸣、会被反复转发。
  打分要克制，大多数内容在 2–6 之间，8 分以上必须真的很好笑。
- category：从 ${CATEGORIES.map((c) => `「${c}」`).join('')} 中选一个。梗图 = 以图为主的笑点（截图、P 图、聊天记录、漫画）；段子 = 以文字为主的笑话；离谱新闻 = 现实中发生的荒诞事件；视频 = 笑点在视频里；表情包 = 可以拿来斗图的反应图；其他 = 都不像。
- tags：最多 5 个中文短标签（每个 2–6 字，不带 #），描述梗、主题或笑点类型，如「猫猫」「职场」「谐音梗」「阴阳怪气」。
- summary：不超过 30 字的一句话，直接说出乐子是什么（这条好笑在哪），不要写「这张图片展示了」之类的废话。
- explain：只有在需要背景知识才能 get 到笑点、或者用到了某个梗时才写，说清梗的出处 / 背景，不超过 80 字；一看就懂的写空字符串 ""。
- nsfw（整数 0–3）：0 安全；1 擦边 / 轻微性暗示 / 衣着暴露；2 色情（露点、明显性内容）；3 露骨性行为。
- gore：血腥、猎奇、令人不适的伤口或尸体，true/false。
- politics：涉及国家领导人、政党、敏感政治议题、地缘冲突站队，true/false。
- tragedy：灾难、事故、死亡、刑案、虐待等严肃负面事件，true/false（即使有人在玩梗也算）。
- ad：广告、推广、引流、带货、抽奖、频道互推，true/false。

只输出 JSON，不要输出任何解释、Markdown 代码块或其他文字。`;

const SINGLE_FORMAT = `输出格式（一个 JSON 对象）：
{"funny": 6.5, "category": "梗图", "tags": ["猫猫", "迷惑行为"], "summary": "……", "explain": "", "nsfw": 0, "gore": false, "politics": false, "tragedy": false, "ad": false}`;

const BATCH_FORMAT = `下面是一批热榜标题，只有标题没有正文。大部分热榜是正经新闻，应该给低分；只有标题本身就很离谱、好笑、有梗的才给高分。
输出格式（一个 JSON 数组，每个标题一项，i 为标题前的编号，必须覆盖全部编号）：
[{"i": 0, "funny": 2, "category": "离谱新闻", "tags": ["……"], "summary": "……", "explain": "", "nsfw": 0, "gore": false, "politics": false, "tragedy": false, "ad": false}]`;

/** 去掉推理块和代码围栏，找出第一个完整的 JSON 对象 / 数组 @param {string} text */
export function extractJson(text) {
  if (typeof text !== 'string') throw new Error('LLM 输出不是字符串');
  const s = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');
  for (let start = 0; start < s.length; start++) {
    const open = s[start];
    if (open !== '{' && open !== '[') continue;
    const end = matchEnd(s, start);
    if (end < 0) continue;
    const chunk = s.slice(start, end + 1);
    for (const candidate of [chunk, chunk.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        return JSON.parse(candidate);
      } catch {}
    }
  }
  throw new Error(`LLM 输出里找不到 JSON: ${s.slice(0, 120)}`);
}

/** 括号配对（跳过字符串） @param {string} s @param {number} start */
function matchEnd(s, start) {
  const stack = [];
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

const toBool = (v) => v === true || v === 1 || (typeof v === 'string' && /^(true|yes|1|是)$/i.test(v.trim()));
const cut = (s, n) => {
  const chars = [...String(s ?? '').trim()];
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
};

/**
 * 把模型给的对象校正成 Judgement；funny 不是数字时视为无效输出。
 * @param {any} obj @param {string} model
 * @returns {import('../shared/post.js').Judgement}
 */
export function normalizeJudgement(obj, model) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('判定结果不是对象');
  const funny = Number(obj.funny);
  if (obj.funny === null || obj.funny === '' || !Number.isFinite(funny)) throw new Error('判定结果缺少 funny');
  let category = typeof obj.category === 'string' ? obj.category.trim() : '';
  if (!CATEGORIES.includes(category)) category = CATEGORIES.find((c) => category.includes(c)) ?? '其他';
  let tags = obj.tags;
  if (typeof tags === 'string') tags = tags.split(/[,，、\s]+/);
  if (!Array.isArray(tags)) tags = [];
  tags = [...new Set(tags.filter((t) => typeof t === 'string').map((t) => cut(t.replace(/^#+|#+$/g, ''), 12)).filter(Boolean))].slice(0, 5);
  const nsfw = Math.round(Number(obj.nsfw));
  return {
    funny: Math.round(Math.min(10, Math.max(0, funny)) * 10) / 10,
    category,
    tags,
    summary: cut(obj.summary, 30),
    explain: cut(obj.explain, 80),
    nsfw: /** @type {0|1|2|3} */ (Number.isFinite(nsfw) ? Math.min(3, Math.max(0, nsfw)) : 0),
    gore: toBool(obj.gore),
    politics: toBool(obj.politics),
    tragedy: toBool(obj.tragedy),
    ad: toBool(obj.ad),
    model,
  };
}

/** @param {string} raw @param {string} model */
export function parseJudgement(raw, model) {
  let j = extractJson(raw);
  if (Array.isArray(j)) j = j[0];
  return normalizeJudgement(j, model);
}

/**
 * 批量结果：按 i 对回 n 个标题（i 缺失 / 越界且条数正好为 n 时按顺序）；无效项为 null。
 * @param {string} raw @param {string} model @param {number} n
 * @returns {(import('../shared/post.js').Judgement|null)[]}
 */
export function parseJudgementArray(raw, model, n) {
  let j = extractJson(raw);
  if (!Array.isArray(j)) j = Array.isArray(j?.items) ? j.items : Array.isArray(j?.results) ? j.results : [j];
  const place = (byPosition) => {
    /** @type {(import('../shared/post.js').Judgement|null)[]} */
    const out = Array(n).fill(null);
    j.forEach((obj, pos) => {
      const i = Number(obj?.i);
      const idx = byPosition || !Number.isInteger(i) ? pos : i;
      if (idx < 0 || idx >= n || out[idx]) return;
      try {
        out[idx] = normalizeJudgement(obj, model);
      } catch {}
    });
    return out;
  };
  const out = place(false);
  if (j.length === n && out.some((x) => !x)) {
    const byPos = place(true);
    if (byPos.filter(Boolean).length > out.filter(Boolean).length) return byPos;
  }
  return out;
}

/** 给模型看的条目描述 @param {import('./source-api.js').RawItem & {source?: string}} item */
export function describeItem(item, imageCount = 0) {
  const lines = [];
  lines.push(`来源：${item.source ?? ''} / ${item.channel}`);
  if (item.author) lines.push(`作者：${item.author}`);
  if (item.title) lines.push(`标题：${item.title}`);
  if (item.text) lines.push(`正文：\n${cut(item.text, 1500)}`);
  const kinds = (item.media || []).map((m) => m.kind);
  if (kinds.length) {
    const v = kinds.filter((k) => k !== 'image').length;
    lines.push(`媒体：${kinds.length} 个（${v ? `${v} 个视频/动图，视频以 2×2 帧拼图或封面给出；` : ''}附上前 ${imageCount} 张）`);
  } else lines.push('媒体：无');
  if (item.comments?.length) {
    lines.push('热评：');
    for (const c of item.comments.slice(0, 5)) lines.push(`- ${c.author ? `${c.author}：` : ''}${cut(c.text, 200)}${c.likes ? `（${c.likes} 赞）` : ''}`);
  }
  if (item.reactions?.length) lines.push(`表情回应：${item.reactions.map((r) => `${r.emoji}${r.count}`).join(' ')}`);
  if (item.sensitive) lines.push('源站把这条标成了敏感内容（打码）。');
  return lines.join('\n');
}

/** 简单信号量 @param {number} n */
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

export const TITLE_BATCH = 30;

/**
 * @param {any} rootConfig
 * @param {{fetch: Function, log?: (...a: any[]) => void}} deps
 */
export function createJudge(rootConfig, { fetch, log = () => {} }) {
  const cfg = rootConfig.llm || {};
  const model = cfg.model;
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  const limit = limiter(Math.max(1, cfg.concurrency ?? 3));
  const timeoutMs = cfg.timeoutMs ?? 180_000;

  /** @param {any[]} messages */
  async function chat(messages) {
    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.3 }),
      timeoutMs,
      proxy: false,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 200)}`);
    const content = JSON.parse(body)?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('LLM 返回空内容');
    return content;
  }

  return {
    /**
     * @param {import('./source-api.js').RawItem & {source?: string}} item
     * @param {string[]} images  JPEG data URL，≤ 4
     */
    judge(item, images = []) {
      return limit(async () => {
        const text = `${describeItem(item, images.length)}\n\n${SINGLE_FORMAT}`;
        const content = [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
        const messages = [{ role: 'system', content: TASTE }, { role: 'user', content }];
        try {
          return parseJudgement(await chat(messages), model);
        } catch (err) {
          log(`判定输出无效，重试一次: ${err.message}`);
          return parseJudgement(await chat(messages), model);
        }
      });
    },
    /**
     * 纯标题批量判定（≤ 30 个一批）。
     * @param {(import('./source-api.js').RawItem & {source?: string})[]} items
     * @returns {Promise<(import('../shared/post.js').Judgement|null)[]>}
     */
    async judgeTitles(items) {
      /** @param {typeof items} batch */
      const runBatch = (batch) =>
        limit(async () => {
          const list = batch.map((it, i) => `${i}. 【${it.channel}】${it.title ?? it.text ?? ''}`).join('\n');
          const messages = [
            { role: 'system', content: TASTE },
            { role: 'user', content: `${BATCH_FORMAT}\n\n${list}` },
          ];
          let raw = '';
          try {
            raw = await chat(messages);
            return parseJudgementArray(raw, model, batch.length);
          } catch (err) {
            log(`批量判定失败: ${err.message}${raw ? ` 输出: ${raw.slice(0, 200)}` : ''}`);
            return Array(batch.length).fill(null);
          }
        });
      const batches = [];
      for (let i = 0; i < items.length; i += TITLE_BATCH) batches.push(items.slice(i, i + TITLE_BATCH));
      const results = (await Promise.all(batches.map(runBatch))).flat();
      // 漏判的再单独补一批
      const missing = results.flatMap((r, i) => (r ? [] : [i]));
      if (missing.length) {
        log(`批量判定缺 ${missing.length} 项，补判一次`);
        for (let k = 0; k < missing.length; k += TITLE_BATCH) {
          const idx = missing.slice(k, k + TITLE_BATCH);
          const again = await runBatch(idx.map((i) => items[i]));
          idx.forEach((i, n) => (results[i] = again[n]));
        }
      }
      return results;
    },
  };
}
