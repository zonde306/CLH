# 神妖伝 XH2（khe / DMM kke_832756）适配分析

- 游戏页：`https://play.games.dmm.co.jp/game/kke_832756`（游戏名「神妖伝 XH2」，内部工程 `mf75`，`zoneKey = W_XH2_JP`，`gameId = 10308`，`publishCode = ONLINEGAME_KHE_OTHER_DMM_PC_JP`，`snKey = mf75`，`tsKey = inGameJPH5`）。
- 形态：Web H5 小游戏（`miniGame = khe`）嵌在 DMM `game_frame` 内运行；公开静态资源在阿里云 OSS / `khe-cdn.ingame.jp`，H 场景加密素材走独立资源 CDN 与密钥服务。

## 1. 资源公开性与鉴权结论

### 1.1 完全匿名公开（无需 token、无加密）
- **公开资源 CDN**：`https://khe-cdn.ingame.jp/resource_jp/`（OSS 桶 `khe-oss.oss-ap-northeast-1`）。
  - 骨骼立绘：`figure/<modulstr>/bones_ske.json`、`bones_tex.json`、`bones_tex.png`（DragonBones 4.5 / 5.5 数据）。
    - 884 个角色（式神 `masType=149` 等 + 守护灵/宠物 `masType=168`）共 872 个唯一 `modulstr`；其中约 77 个 `hide:1` 的「海外预留」守护灵占位条目官方尚未上传骨骼与头像（立绘页自动降级绘制提示卡片，卡面 tab 仅在有本地头像时显示）。
  - 头像：`icons/shikigami/card/<iconId>.png`（807/884 已内置打包在 `seed/icons` 并落盘到 `library/cdn/icons/card/<characterId>.png`）。
  - 聊天剧情表：`plot/plot_<type>.json` 或静态剧本 JSON（已离线编译进种子：206 篇 `chatStories`）。内置聊天剧本按角色归属（`plotType` 1/76/202/204：神話対話 / 江湖対話 / 神姫対話 / 常世対話）。
- **H 场景入口与剧本（未解锁也可拉！）**：
  - 需要小游戏 token `ptok`（有效期约 3 小时，JWT `exp`）调用 `POST https://ingame.ingame.jp/api/MiniGame/initData2`（body `application/x-www-form-urlencoded`：`token=<ptok>&resourceId=11&heroId=<角色id>`）。
  - 实测 **未拥有/未解锁角色（`isUnlock=0`）同样返回完整 `itemList` 条目**（含 `id`、`resPath`、`bgImg`、`resType`、解锁提示等）。当前游戏 H 入口共 28 个 `heroId`、86 个 `item` 场景，**种子已内置全部 86 个 H 场景条目及其剧本时间轴**（剧本 JSON 在种子生成时已全量离线解密烘焙进 `seed.json.gz` 与剧情 JSON，观看文字/语音时间轴本身不依赖在线剧本拉取；新剧本可用「拉取新角色 / 更新会话」刷新）。
  - `getJsonContent`（参数 `id = resPath 文件名`）也返回 `jsonStr`（base64，可能再 gzip），失败时回退 CDN `.bin` 解密（`jsonKeyPathForResPath`）。

### 1.2 需要会话 Token + 美区出口 IP 的资源
以下三类资源**需要鉴权且服务端校验出口 IP（绑定 getConfig 时的海外/美区 IP）**：
1. **加密 H 场景资源包 `.bin`**（静态 CG、动态图/立绘差分等）：
   - URL：`{cdnUrl}/{keyPath}.bin`，其中 `cdnUrl` 由 `getConfig` 下发（当前 `https://xyres.jcbgame.com/sdk-common-allres-control`），`keyPath` 以 `khe/` 开头且不带 `.bin`。
   - 加密：AES-128-CBC，`buf[0:16]` 为 IV，其余为密文（`decryptBin`）。
   - 密钥接口：`POST {serviceUrl}/videos/m3u8/khe/resource?token=<st>&resourceId=11&type=miniGame`（`serviceUrl` 默认 `https://m3u8.inntt.com`），body 为 JSON 字符串数组 `["khe/mg/...","..."]`（每批最多 20 个）。返回 `{msg:"success", data:{keyPath: base64Key}}`。
2. **资源解密密钥对应的 `st`（serviceToken）**：
   - 由 `POST https://ingame.ingame.jp/api/MiniGame/getServiceToken`（body `token=<ptok>&resourceId=11`）获取；**固定走美区 socks5 代理**（`defaultUsProxy()`，默认 `socks5://127.0.0.1:1080`，可用环境变量 `KHE_US_PROXY` / `KHE_PROXY` 覆盖）。`st` 服务端会过期/失效，密钥接口返回 401/403 或 `msg !== 'success'` 时代码会自动用缓存 `ptok` 刷新 `st`。
3. **H 动态场景视频 HLS（m3u8）**：
   - 播放列表 URL 需带 `param` 参数：`param = AES-128-ECB(keyPath, st 的最后 16 个字符作 key)` 的 base64。
   - 每个 `.ts` 分片用 HLS `EXT-X-KEY` 的 `URI` 下载 16 字节 AES-128-CBC key，IV 取 `IV` 属性（十六进制）或分片序号 big-endian 填充 16 字节，解密后用 ffmpeg 无损拼接转封装为 MP4（`-c copy`）供浏览器 `<video>` Range 播放。

### 1.3 完整会话获取链路（`src/khe-api.ts`）
1. 用户在已登录游戏页执行控制台提取代码（悬浮 DOM 面板展示 JSON），粘贴到 CLH「拉取新角色 / 更新会话」。
2. 若输入含 `ptok`：直接调 `getServiceToken` 换 `st`（若过期且有未过期 `platJwt` 则走完整链路）。
3. 若仅有 `platJwt`（DMM 平台 JWT，payload 含 `platform_id=10005`、无 `server_id`；区别于 `ptok` 的 `server_id='40'`）：
   - `POST https://isp2.hkcxsd.com/sdk/login/index` 兑换 `openId` 等；
   - `GET https://khe-login.ingame.jp/client/uid` 获取 `uid` / `loginKey`（`lkey`）；
   - WebSocket 连接 `wss://khe-gate.ingame.jp/ws/?host=172.16.1.59&port=10102`，发送 opcode 3150 登录签名帧（`uid`、`key: lkey`、`sid: 40`）完成握手；
   - 美区代理下 `POST https://ingame.ingame.jp/api/MiniGame/getConfig` 获取 `cdnUrl`、`serviceUrl`、`resourceId` 与绑定美区 IP 的会话环境。
4. 会话缓存在项目目录 `state/khe-session.json`，媒体缓存索引在 `state/media-cache.json`。播放 H 场景时（`GET /games/khe/api/media?kp=...`）若本地未缓存自动在线解密并落盘；H 视频走 `GET /games/khe/api/hls-video?rel=...`（未完成时前端轮询直至 `/library/hvideo/<hash>.mp4` 可播放）。

## 2. 剧情与演出格式

### 2.1 H 场景时间轴 JSON（`kind: 'h-scene'`）
- 由加密剧情 JSON 解码为 `{ info, item: { itemList, lines, ... }, heroId, itemId }`（`src/catalog.ts` / `collect.ts` 负责把种子内嵌剧本写到 `library/stories/<storyId>.json`）。
- `lines` 中每条记录是带时间偏移 `time`（ms）的指令，前端 `viewer/h-player.ts`（`HSceneStoryPlayer`）按 `time` 驱动演出：
  - 图片切换：通过 `/games/khe/api/media?kp=<keyPath>` 获取解密后的 JPEG/PNG（或 `type` 指示的远程图），支持立绘位移/透明度过渡。
  - 文本：`lines` 中对白与旁白按时间显示在底部文本框（角色名 + 日文台词）。
  - 语音与 BGM：以 `new Audio('/games/khe/api/media?kp=<voiceKp>')` 播放（服务端自动解密 MP3 并支持 HTTP Range，实测语音与 BGM 返回 206 流式播放）。
  - 动态片段（H 场景视频）：调用 `/games/khe/api/hls-video?rel=<keyPath>`，后台解密 HLS 并合成 MP4 后切换 `<video>` 播放；未下载时显示下载进度状态。
- 用户控制：开始/暂停、上一条/下一条/跳进度、倍速（0.5x/1x/2x/4x）、音量开关/滑条、循环、全屏、自动隐藏控件。

### 2.2 聊天剧情（`kind: 'chat'`）
- `viewer/story-player.ts` 按 `data.kind` 分发到 `KheChatStoryPlayer`（聊天气泡 UI），按 `type`（对话/表情/图片/系统提示等）逐条推进渲染，支持头像图标（`character.icon`）与打字节奏控制。

### 2.3 动态骨骼立绘（DragonBones）
- `viewer/dragonbones-player.ts`：纯 Canvas2D 解析 DragonBones 4.5/5.5 JSON（`ske` 骨骼树、`skin` slot/skin slot 映射、`tex` `SubTexture` 宽高与旋转/frameX/frameY/frameWidth/frameHeight 裁剪），支持 `fly` 时间轴变换、Z 序显示（`z` 或绘制顺序）与多动画（`Normal` 等）选择；`BonesCache` 在模块内缓存已加载的 `ske`/`tex`/`png`（同源 `library/` 本地已下载资源优先，未下载走 `/games/khe/api/skeleton-asset?mod=...` 在线拉取并落盘）。
- 守护灵等无骨骼条目：自动回退静态卡面头像；头像也不存在的预留占位宠物绘制角色名提示卡片，不让壳层进入「立绘加载失败」状态。

## 3. 网络与代理要求
- 公开 CDN `khe-cdn.ingame.jp` 在本机大陆直连可能黑洞超时：`src/source.ts` `cdnFetch` 直连超时缩短至 4.5s，连续失败 2 次后进程内直接切换 socks5 代理。
- 加密 `.bin`、密钥接口 `resource`、HLS 播放列表与密钥、以及 `getServiceToken` / `getConfig` **固定走美区 socks5 代理**（默认 `socks5://127.0.0.1:1080`），否则服务端返回 403 或密钥不匹配。

## 4. 目录结构与测试
- `src/config.ts`：常量、CDN/SDK/ISP2/登录服/WSS 地址、`defaultUsProxy()`。
- `src/source.ts`：HTTP（socks5/直连）请求、CDN 回退下载、AES-CBC/ECB、gzip 解压、原子写、`mapLimit`。
- `src/session.ts`：token 输入解析（字符串 JSON 或 JWT）、`CONSOLE_SNIPPET`（无 `alert`、跨 iframe 兼容、悬浮面板复制）。
- `src/khe-api.ts`：完整登录链、token 刷新、`getResourceKeys`、`decryptBin`、HLS 下载与 MP4 合成、媒体缓存。
- `src/catalog.ts`：种子读取、剧情文件写入与提取 `extractLibrary`（`library/index.json`）。
- `src/collect.ts`：`collectResources`（按 `scope` 下载骨骼立绘 / CG / 语音 / 剧本 / HLS MP4）与 `refreshCatalogFromServer`（对全部已知 H `heroId` 并发 `initData2` 差集拉取新 H 剧本）。
- `src/index.ts`：游戏入口（`createService` / `createDiscoveryService` / `collect` / `initializeData`）。
- `viewer/`：`entry.ts`、`profile.ts`（`discoveryIds:false`、`discoverySession` 配置、品質 5–11 筛选、合集卡 `group-h-all`/`group-chat-all`）、`character-view.ts`、`dragonbones-player.ts`、`h-player.ts`、`story-player.ts`、`styles.css`。
- 构建：`node --import tsx -e "require('./tools/build-viewer.ts').buildViewer({ids:['khe'], shell:false})"`。
- 测试：`tests/khe.test.ts`（7 项离线单测，全仓 `npm test` 85/85 通过，`npx tsc --noEmit` 0 错）。
