// 采集源适配器接口（仅类型定义，无运行时代码）。
//
// 每个源模块 src/collector/sources/<name>.js 导出：
//   export const name = '<SOURCES 之一>';
//   export async function collect(ctx) → RawItem[]
// 只需返回"可能是新的"内容；核心会再按 id 去重、处理媒体、判定、推送。
// 需要登录但没配好 / 已失效时抛 NeedsLoginError（../errors.js），核心记录提示并跳过。

/**
 * 源给出的待处理媒体（url 与 buffer 二选一）。
 * @typedef {object} RawMedia
 * @property {'image'|'video'|'animation'} kind
 * @property {string} [url]
 * @property {Buffer} [buffer]                    已下载好的字节（如 MTProto）
 * @property {Record<string, string>} [headers]   下载需要的额外请求头（如 Referer）
 * @property {string} [posterUrl]                 视频封面地址
 * @property {Buffer} [posterBuffer]
 * @property {number} [size]                      已知字节数（超限视频可跳过下载）
 * @property {number} [w]
 * @property {number} [h]
 * @property {number} [duration]                  秒
 */

/**
 * 源适配器产出；核心补齐 id / source / media 文件 / engagement / ai / collectedAt。
 * @typedef {object} RawItem
 * @property {string} sourceId                    源内唯一 id（TG：`频道名/消息id`，相册取组内最小消息 id）
 * @property {string} channel
 * @property {string} url
 * @property {string} [author]
 * @property {string} [title]
 * @property {string} [text]
 * @property {RawMedia[]} media
 * @property {{emoji: string, count: number}[]} [reactions]
 * @property {import('../shared/post.js').Post['metrics']} metrics
 * @property {{author?: string, text: string, likes?: number}[]} [comments]
 * @property {string} [embed]
 * @property {boolean} [sensitive]
 * @property {number} publishedAt                 unix 毫秒
 * @property {boolean} [textOnly]                 纯标题类（热榜）：核心批量判定，低于阈值直接丢弃
 */

/**
 * @typedef {object} SourceContext
 * @property {any} config                         collector.json 里 sources.<name> 配置块
 * @property {any} rootConfig                     整个 collector.json（取 proxy 等全局项）
 * @property {number} [limit]                      本轮单源最多处理条数（run.js --limit）
 * @property {(url: string, init?: RequestInit & {proxy?: boolean, timeoutMs?: number}) => Promise<Response>} fetch
 *           proxy 缺省取本源配置的 proxy 开关
 * @property {{get(key: string): any, set(key: string, value: any): void}} state   本源私有的持久化 KV（游标等）
 * @property {(...args: any[]) => void} log
 * @property {string} secretsDir                  登录态 / 会话文件目录（仓库根下 .secrets/）
 * @property {(sourceId: string) => boolean} isSeen  该条是否已推送过 / 已判定丢弃（下载媒体前可先跳过）
 */

export {};
