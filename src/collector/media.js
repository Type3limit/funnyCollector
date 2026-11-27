// 媒体处理（契约第 3 步）+ LLM 输入：下载 → WebP 主图 / 缩略图（sha1 命名）、dHash；
// 视频 ≤ maxVideoMB 落地 mp4 + 封面缩略图，超限只留封面 + remoteUrl；LLM 用 ≤768px JPEG data URL（视频为 2×2 帧拼图）。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { dhashFromPixels } from './dedupe.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = promisify(execFile);

/** 优先使用仓库内自带 bin/<name>.exe（一键包便携目录），回退系统 PATH。 */
export function resolveBin(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const local = join(ROOT, 'bin', exe);
  return existsSync(local) ? local : name;
}
export const LLM_EDGE = 768;
export const LLM_MAX_IMAGES = 4;
const MB = 1024 * 1024;

export class TooLargeError extends Error {}

/** @param {Buffer} buf */
const sha1 = (buf) => createHash('sha1').update(buf).digest('hex');

/** 按魔数识别 @param {Buffer} buf */
export function sniff(buf) {
  if (buf.length < 12) return 'unknown';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  return 'unknown';
}

/**
 * 带体积上限的下载。
 * @param {Function} fetch @param {string} url @param {Record<string,string>|undefined} headers @param {number} maxBytes
 */
export async function download(fetch, url, headers, maxBytes, timeoutMs = 60_000) {
  const res = await fetch(url, { headers, timeoutMs });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`下载失败 HTTP ${res.status}: ${url.slice(0, 120)}`);
  }
  const len = Number(res.headers.get('content-length'));
  if (len > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new TooLargeError(`超过上限 ${(len / MB).toFixed(1)} MB`);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      await res.body.cancel?.().catch(() => {});
      throw new TooLargeError(`超过上限 ${(total / MB).toFixed(1)}+ MB`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** 64 位 dHash（首帧） @param {Buffer} buf */
export async function computeDHash(buf) {
  const px = await sharp(buf, { failOn: 'none' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  return dhashFromPixels(px);
}

/** 首帧 → ≤edge 的 JPEG data URL @param {Buffer} buf */
export async function toLlmDataUrl(buf, edge = LLM_EDGE) {
  const jpg = await sharp(buf, { failOn: 'none' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

/** @param {Buffer} buf @param {number} edge */
async function webpThumb(buf, edge) {
  return sharp(buf, { failOn: 'none' })
    .rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 72 })
    .toBuffer();
}

/** ffprobe 取时长 / 宽高 @param {string} file */
async function probe(file) {
  try {
    const { stdout } = await run(resolveBin('ffprobe'), [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'format=duration:stream=width,height', '-of', 'json', file,
    ], { windowsHide: true, timeout: 30_000 });
    const j = JSON.parse(stdout);
    return {
      duration: Number(j.format?.duration) || undefined,
      w: j.streams?.[0]?.width,
      h: j.streams?.[0]?.height,
    };
  } catch {
    return {};
  }
}

/** ffmpeg 输出一帧 JPEG（-vf 自定） @param {string} file @param {string[]} pre @param {string} vf */
async function ffmpegFrame(file, pre, vf) {
  const { stdout } = await run(resolveBin('ffmpeg'), [
    '-v', 'error', ...pre, '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { windowsHide: true, timeout: 60_000, encoding: 'buffer', maxBuffer: 64 * MB });
  if (!stdout.length) throw new Error('ffmpeg 没有输出帧');
  return stdout;
}

/** 均匀取 4 帧拼 2×2 @param {string} file @param {number|undefined} duration */
export async function videoGrid(file, duration) {
  const cell = LLM_EDGE / 2;
  const fps = duration && duration > 0 ? `fps=${(4 / duration).toFixed(4)},` : 'fps=1,';
  const vf = `${fps}scale=${cell}:${cell}:force_original_aspect_ratio=decrease,pad=${cell}:${cell}:(ow-iw)/2:(oh-ih)/2,tile=2x2`;
  try {
    return await ffmpegFrame(file, [], vf);
  } catch {
    return ffmpegFrame(file, [], `scale=${LLM_EDGE}:${LLM_EDGE}:force_original_aspect_ratio=decrease`);
  }
}

/**
 * @typedef {object} ProcessedMedia
 * @property {import('../shared/post.js').MediaRef[]} media
 * @property {string[]} files          要上传的文件名（都在 mediaDir 下）
 * @property {bigint[]} imageHashes
 * @property {string[]} llmImages      ≤ 4 个 JPEG data URL
 * @property {number} failed           处理失败的媒体数
 */

/**
 * @param {{rootConfig: any, mediaDir: string, log?: (...a: any[]) => void}} opts
 */
export function createMediaProcessor({ rootConfig, mediaDir, log = () => {} }) {
  const cfg = rootConfig.media || {};
  const imageMaxEdge = cfg.imageMaxEdge ?? 1600;
  const thumbMaxEdge = cfg.thumbMaxEdge ?? 480;
  const maxImages = cfg.maxImagesPerPost ?? 9;
  const maxVideoBytes = (cfg.maxVideoMB ?? 20) * MB;
  const maxImageBytes = 30 * MB;
  mkdirSync(mediaDir, { recursive: true });

  /** @param {Buffer} buf @param {string} ext */
  const save = (buf, ext) => {
    const name = `${sha1(buf)}.${ext}`;
    const path = join(mediaDir, name);
    if (!existsSync(path)) writeFileSync(path, buf);
    return name;
  };

  /** @param {Buffer} buf */
  async function processImage(buf) {
    const meta = await sharp(buf, { animated: true, failOn: 'none' }).metadata();
    const animated = (meta.pages ?? 1) > 1;
    const { data: main, info } = await sharp(buf, { animated, failOn: 'none' })
      .rotate()
      .resize({ width: imageMaxEdge, height: imageMaxEdge, fit: 'inside', withoutEnlargement: true })
      .webp(animated ? { quality: 75, effort: 3 } : { quality: 82 })
      .toBuffer({ resolveWithObject: true });
    const thumb = await webpThumb(buf, thumbMaxEdge);
    const file = save(main, 'webp');
    const thumbName = save(thumb, 'webp');
    return {
      ref: { kind: /** @type {const} */ ('image'), file, thumb: thumbName, w: info.width, h: info.pageHeight ?? info.height },
      files: [file, thumbName],
      hash: await computeDHash(buf),
      llm: await toLlmDataUrl(buf),
    };
  }

  /** @param {import('./source-api.js').RawMedia} rm @param {import('./source-api.js').RawItem} item @param {Function} fetch */
  async function processVideo(rm, item, fetch) {
    let video = rm.buffer ?? null;
    if (!video && rm.url && !(rm.size && rm.size > maxVideoBytes)) {
      try {
        video = await download(fetch, rm.url, rm.headers, maxVideoBytes, 180_000);
      } catch (err) {
        if (!(err instanceof TooLargeError)) throw err;
        log(`视频超限，只留封面: ${item.url} (${err.message})`);
      }
    } else if (!video && rm.size && rm.size > maxVideoBytes) {
      log(`视频 ${(rm.size / MB).toFixed(1)} MB 超限，只留封面: ${item.url}`);
    }
    if (video && video.length > maxVideoBytes) video = null;
    let poster = rm.posterBuffer ?? null;
    if (!poster && rm.posterUrl) {
      poster = await download(fetch, rm.posterUrl, rm.headers, maxImageBytes).catch((err) => {
        log(`封面下载失败: ${err.message}`);
        return null;
      });
    }
    /** @type {import('../shared/post.js').MediaRef} */
    const ref = { kind: rm.kind === 'animation' ? 'animation' : 'video' };
    const files = [];
    let llm = null;
    if (video) {
      const ext = sniff(video) === 'webm' ? 'webm' : 'mp4';
      ref.file = save(video, ext);
      files.push(ref.file);
      const path = join(mediaDir, ref.file);
      const info = await probe(path);
      ref.duration = rm.duration ?? (info.duration ? Math.round(info.duration * 10) / 10 : undefined);
      ref.w = rm.w ?? info.w;
      ref.h = rm.h ?? info.h;
      if (!poster) {
        poster = await ffmpegFrame(path, ['-ss', ref.duration && ref.duration > 2 ? '1' : '0'], 'scale=iw:ih').catch(() => null);
      }
      llm = await videoGrid(path, ref.duration)
        .then((jpg) => toLlmDataUrl(jpg))
        .catch((err) => {
          log(`视频拼图失败，退回封面: ${err.message}`);
          return null;
        });
    } else {
      ref.remoteUrl = item.url;
      if (rm.w) ref.w = rm.w;
      if (rm.h) ref.h = rm.h;
      if (rm.duration) ref.duration = rm.duration;
    }
    let hash = null;
    if (poster) {
      try {
        ref.thumb = save(await webpThumb(poster, thumbMaxEdge), 'webp');
        files.push(ref.thumb);
        if (!ref.w || !ref.h) {
          const m = await sharp(poster).metadata();
          ref.w ??= m.width;
          ref.h ??= m.height;
        }
        hash = await computeDHash(poster);
        llm ??= await toLlmDataUrl(poster);
      } catch (err) {
        log(`封面处理失败: ${err.message}`);
      }
    }
    return { ref, files, hash, llm };
  }

  /**
   * @param {import('./source-api.js').RawItem} item
   * @param {Function} fetch  源的 ctx.fetch（按源配置走代理）
   * @returns {Promise<ProcessedMedia>}
   */
  async function processItem(item, fetch) {
    /** @type {ProcessedMedia} */
    const out = { media: [], files: [], imageHashes: [], llmImages: [], failed: 0 };
    let images = 0;
    for (const rm of item.media || []) {
      try {
        let res;
        const buf = rm.buffer;
        const looksImage = rm.kind === 'image' || (buf && ['gif', 'webp', 'jpg', 'png'].includes(sniff(buf)));
        if (looksImage) {
          if (images >= maxImages) continue;
          images++;
          const data = buf ?? (await download(fetch, /** @type {string} */ (rm.url), rm.headers, maxImageBytes));
          res = await processImage(data);
        } else {
          res = await processVideo(rm, item, fetch);
        }
        if (!res.ref.file && !res.ref.thumb && !res.ref.remoteUrl) throw new Error('没有可展示的地址');
        out.media.push(res.ref);
        out.files.push(...res.files);
        if (res.hash !== null) out.imageHashes.push(res.hash);
        if (res.llm && out.llmImages.length < LLM_MAX_IMAGES) out.llmImages.push(res.llm);
      } catch (err) {
        out.failed++;
        log(`媒体处理失败 ${item.url}: ${err.message}`);
      }
    }
    return out;
  }

  return { processItem };
}
