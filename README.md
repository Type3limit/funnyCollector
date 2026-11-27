# 乐子收集器 funnyCollector

从 Telegram 频道、B站、贴吧、煎蛋、虎扑、豆瓣、Lemmy、热榜、X 抓段子 / 梗图 / 离谱新闻，用本机大模型（`devin/swe-2-1`）判定好不好笑、打标签、写梗解释、过滤广告 / 灾难 / NSFW，推到 **https://nasbridge.online/fun/**（公开，无需登录），手机、公司电脑打开就是朋友圈式信息流。

```mermaid
flowchart LR
  subgraph PC[Windows 本机 · 每 5 分钟]
    S[各来源适配器] --> M[媒体落地<br/>WebP + 缩略图 + dHash]
    M --> D[去重 + 互动分位]
    D --> L[LLM 判定<br/>127.0.0.1:3425]
  end
  L -->|HTTPS ingest| SV[nasbridge 服务端<br/>node:sqlite + 媒体文件]
  SV --> B[浏览器 / 手机<br/>朋友圈卡片]
  B -->|好笑 / 不好笑 / 收藏 / 已读| SV
```

采集必须在本机跑：Telegram / X 要走本机代理（`127.0.0.1:7890`），大模型网关也只在本机；服务器在国内，只负责存储和展示，本机关机时照样能刷已有内容。


### P2P 媒体分发（2026-11-27 上线）

服务器的出站带宽只有约 4 Mbps、磁盘 50 GB，大视频/动图直存直发两头都顶不住。所以超过 `mediaPeer.remoteMediaKB`（默认 1500 KB）的文件**不传到服务器**：留在采集机上，由常驻的媒体对等端（`src/media-peer/`）经 WebRTC DataChannel 直接发给浏览器。

- 观看路径：HTTP 先行（不卡），页面后台走 P2P 把同一个文件拉进 CacheStorage；之后再看（重进、切图、别人也看）由 Service Worker 从缓存直接给，服务器流量归零。
- 兜底：P2P 失败（公司网封 UDP、打洞不通）时浏览器直接 HTTP 拉服务器，服务器经对等端的 WebSocket 以 credit 流控把文件中转出去——带宽成本和直发一样，可用性不赌打洞。
- 信令：浏览器 POST `/api/rtc/offer`（非 trickle ICE）→ 服务器经 WSS 转给对等端 → 应答。STUN 用服务器上的 coturn（`stun:nasbridge.online:3478`）。
- 对等端不在线时帖子照发：视频/大图暂时打不开，其余内容不受影响（小文件和缩略图一直在服务器上）。

依赖取舍：对等端用 `@roamhq/wrtc` 原生库（NAS Bridge 生产同款）；`werift-webrtc` 纯 JS 但实测 SCTP 传不动数据，弃用。`RTCPeerConnection` 在 Chromium 的 Service Worker 里不存在，所以 WebRTC 端点在主页面（`web/p2p.js`）,Service Worker 只做缓存层。

启动对等端：`npm run peer`（前台）或 `pwsh -File scripts/install-peer-task.ps1`（注册计划任务，开机 + 每 5 分钟自愈）。换采集机时把 `data/media/` 一起拷过去，peer 跟着走。

## 目录

| 路径 | 内容 |
|---|---|
| `src/collector/` | 采集端（本机跑）：`run.js` 入口、`sources/` 各来源适配器 |
| `src/server/` | 服务端（服务器跑，零 npm 依赖，Node 24 自带 `node:sqlite`） |
| `src/shared/post.js` | 统一帖子结构与校验，两端共用 |
| `web/` | 前端（原生 JS，无构建） |
| `deploy/` | systemd 单元、nginx 片段 |
| `scripts/` | 部署、Windows 计划任务、Telegram 登录 |

## 一键运行包（Windows)

不想装 Node、不想敲命令？去 [Releases](https://github.com/Type3limit/funnyCollector/releases) 下 `funnyCollector-win-x64.zip`（已含 Node 24 运行时和全部依赖，解压即用），双击 `启动管理面板.bat`，浏览器里打开管理面板，跟着「安装向导」走：

- 状态自检：依赖 / 配置 / token / 计划任务 / Telegram 登录，缺哪项点哪项
- 运维操作：立即采集（实时输出）、peer 启停重启、连通性检测（服务器+token / LLM / 代理）、Telegram 交互式登录（复用 Desktop 或手机号）
- 配置编辑：表单改服务器地址、token、各来源开关/间隔/Cookie 等，敏感字段打码显示

面板只在 `127.0.0.1:8877` 监听，外网访问不到。也可以在任何机器上 `npm run ui` 手动起。

## 采集端（本机）

```bash
npm install
cp config/collector.example.json config/collector.json   # 填 server.ingestToken
node src/collector/run.js --dry-run --force --source=bilibili --limit=5   # 试跑，不推送，结果写 data/dry-run.json
node src/collector/run.js                                               # 正式跑：按各源 intervalMin 决定跑哪些
pwsh -File scripts/install-task.ps1                                     # 注册计划任务：每 5 分钟一次，无窗口
```

- `server.ingestToken` = 服务器 `~/funny-collector-data/.env` 里的 `INGEST_TOKEN`。
- 参数：`--dry-run`、`--source=<名>`、`--force`（忽略间隔）、`--limit=<n>`（每源每次最多处理条数）。各源的抓取间隔是配置里的 `intervalMin`：X 15 分钟（Cookie 登录的账号抓太勤容易被风控），其余 5 分钟。
- 日志：`data/collector.log`；状态库：`data/collector.db`（`--dry-run` 用独立的 `data/collector.dry-run.db`）；登录态：`.secrets/`（都不进 git）。

### 判定与筛选

每条内容交给 `devin/swe-2-1`（图片压到 768px 以内，视频取 2×2 帧拼图）输出：乐子分 0–10、类型、标签、一句话概括、梗解释（需要背景才 get 到时才写）、NSFW 等级、血腥 / 政治 / 灾难 / 广告标记。广告、政治、灾难、血腥、色情（NSFW ≥ 2）不进信息流；热榜标题低于 `minFunny`（默认 5）直接丢弃。图片 dHash 和文本哈希做 30 天去重，同一张梗图被多个来源搬运只留一份。

## 来源与登录

| 来源 | 现状 | 需要你做的 |
|---|---|---|
| Telegram @woshadiao / @wtmsd / @ruheyushadiaoxiangchu / @goworkbitch / @FoolishTraceWind | 已登录，走 MTProto（没登录时退回 t.me/s 网页预览） | 无 |
| B站 鬼畜 / 动物排行（rid 1007 / 1024）+ 综合热门 | 免登录；热评接口请求太密会被 412 限流，单次最多 40 次、遇 412 本轮停 | 无 |
| 贴吧 弱智吧 / 孙笑川吧 / 滑稽吧 | 免登录（安卓客户端接口），每吧每次约 12 帖 | 被拦时填 `sources.tieba.bduss` |
| 煎蛋 4 小时热榜 / 无聊图 / 树洞 | 免登录，附高赞蛋友吐槽 | 无 |
| 虎扑 步行街主干道 | 免登录，附高赞亮评与配图 | 无 |
| 豆瓣小组 可爱事物 / 劝分 / π组 / 甜美小组 | 免登录 | 无 |
| Lemmy c/memes / c/funny / c/aww | 免登录，走代理 | 无 |
| 热榜 知乎 / 百度 / B站热搜 / 抖音 / 头条 / V2EX | 免登录（V2EX 走代理） | 无 |
| 热榜 微博热搜 | 没 Cookie 返回 403，自动跳过 | 填 `sources.hotlist.weiboCookie` |
| X | 默认关闭 | 见下方 X |

**Telegram**（已完成）：会话 `.secrets/telegram.session` 是用本机 Telegram Desktop 的登录态批准出来的独立会话，不需要验证码，也不用申请 api_id。

- 原理：`npm run tg:login:desktop` 只读解析 `%APPDATA%\Telegram Desktop\tdata` 拿到桌面端的授权密钥，用它（经同一个 Clash 代理，只连一次）调用 `auth.acceptLoginToken` 批准新会话——相当于用手机扫码登录桌面版；之后采集只用新会话，不再碰桌面端密钥。新会话沿用 Telegram Desktop 的公开 API 凭据（2040）。
- Telegram「设置 → 设备」里会多一条 **funnyCollector**（Telegram Desktop）。不想用了就终止这一条，**别终止本机 Telegram Desktop 那条**。会话失效时（日志提示需要登录）重跑 `npm run tg:login:desktop`。
- 桌面端设了本地密码会提示输入；账号开了两步验证会提示输两步验证密码。
- 能收到验证码的机器也可以用 `npm run tg:login`：手机号 + 验证码登录，需要 https://my.telegram.org → API development tools 申请的 api_id / api_hash。

**X**

1. 浏览器登录 x.com，F12 → Application → Cookies → `https://x.com`，复制 `auth_token` 和 `ct0`，填到 `sources.x.authToken` / `sources.x.ct0`，`sources.x.enabled` 改成 `true`。
2. 想跟的账号写进 `sources.x.users`，搜索词写进 `sources.x.queries`（`{query, name}`）。
3. 日志出现「queryId 全部失效」：在 x.com 搜一次，DevTools Network 里找 `/i/api/graphql/<id>/SearchTimeline`，把 `<id>` 填到 `sources.x.queryIds.SearchTimeline`。

**微博热搜**：浏览器登录 weibo.com，F12 → Network 里任意一个 weibo.com 请求，复制请求头里整段 `Cookie`，填到 `sources.hotlist.weiboCookie`。

**贴吧**（目前用不到）：日志出现「贴吧需要登录」时，浏览器登录 tieba.baidu.com，把 Cookie 里 `BDUSS` 的值填到 `sources.tieba.bduss`。

## 网页

网站公开，任何人打开即可浏览，不用登录。已读、好笑 / 不好笑、收藏是全站共享的一份状态，在手机和电脑上刷会互相同步；把链接给别人看的话，别人看过的内容也会从精选里消失。

- **精选**：没看过、乐子分 ≥ 5 的内容，按「乐子分 + 互动热度 + 偏好」排序并随时间衰减（半衰期 72 小时）；看过的不再出现。**最新**按发布时间；**收藏**是点过收藏的。
- **偏好**：好笑 / 不好笑 / 收藏会调整对应频道和标签的权重，越用越贴口味。
- **老板键**：`Esc` 一键切到以假乱真的 Excel 表格，再按 `Esc` 回到原来的位置；手机上点顶部表格图标。
- **设置**（右上角齿轮）：摸鱼模式（所有图片 / 视频先打码，悬停或点一下才显示）、伪装标题（标签页显示「工作簿1 - Excel」）。
- 色情内容（NSFW ≥ 2）服务端一律不下发：服务器在国内且网站公开，公开传播这类内容会连累整个 nasbridge.online。擦边内容和源站标了敏感的图默认模糊，点一下才看；九宫格点开是原图，左右切换。

## 服务端（nasbridge.online）

已完成的一次性准备：

- Node 24 独立安装在 `~/.local/node24`（不影响系统自带的 Node 20）；
- 数据目录 `~/funny-collector-data`（`.env`、SQLite、`media/`）；
- systemd 单元 `funny-collector`（`deploy/funny-collector.service`，监听 `127.0.0.1:18850`，内存上限 300M）；
- nginx：`/etc/nginx/snippets/funny-collector.conf`（`deploy/nginx-funny-collector.conf`）已 include 进 `nasbridge.online` 的 443 server 块，改之前备份为 `nasbridge.online.before-fun-<时间戳>`。

更新代码：`bash scripts/deploy.sh`（打包 `src/server`、`src/shared`、`web` 上传并重启服务）。

`.env` 变量：

| 变量 | 含义 |
|---|---|
| `PORT` / `HOST` | 监听地址，默认 `127.0.0.1:18850` |
| `DATA_DIR` | 数据目录 |
| `INGEST_TOKEN` | 采集端推送用的令牌（唯一的鉴权） |
| `RETENTION_DAYS` | 非收藏内容保留天数（默认 30） |
| `HALF_LIFE_HOURS` | 精选排序的时间半衰期（默认 72） |

## 测试

```bash
npm test
```
