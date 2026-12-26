# おさわり勇者さまR Re:Quest（osayurrequest）适配与技术记录

- 游戏页：`https://play.games.dmm.co.jp/game/osayurrequest_598632`
- 平台：Cocos2d-html5 / LayaWeb 系 H5 包（`assets/scripts` webpack bundle），纯静态 HTTP 资源 + Spine 3.8 二进制骨骼 + 明文 JSON 剧本 + MP3/JPG/PNG/MP4，**无 Unity bundle**。
- 适配代码：`games/osayurrequest/`，内置种子 `seed/catalog.json.gz`（~212KB，含 161 名战姬 + `id:'main'` 全剧情/资源总览，共 162 项；130 篇完整剧本 JSON 全部内置于种子）。

## 1. 鉴权、CDN 与加密结论

- **全量必要资产完全无需登录/DMM cookie/ticket**：
  - 源站 `https://osawari-re18.game.alesgames.com` 匿名 `200/206` 直接提供：
    - 表数据 `/data.ss`（7.22MB，616 张表，`q_god_info`、`q_skin`、`q_translate`、`q_story_episode`、`q_soundevent`、`q_ai_desc` 等）、`/godstory.ss`、`/preload.ss`
    - 剧本 JSON `/res/jsd/story/chapter{X}-{Y}.json`（实测 120+ 主线含未进 `q_story_episode` 的章节）及 `/res/jsd/story/role/chapter<godId>-<sec>.json`（当前官方仅 15007 有 7 个角色剧情 JSON）
    - **未公开/未解锁 R18 剧本同样匿名 200**：`/res/jsd/story/adult/index.json`（`main:["2-1"]`，`role:["15007-7","15007-9"]`）及对应 `/res/jsd/story/adult/role/chapter...json`、`adult/chapter...json`（含 `adult/r18_025_v2` R18 Spine 与 R18 配音引用，客户端 `ADULT_STORY_DEFAULT_ON=false` 也不影响静态拉取）。
  - R18 配置接口免鉴权匿名 `POST` 空 JSON `{}` 返回完整数据（无需 Origin/cookie）：
    - `POST /api/aichat/adult-config`（AIChat `ai_desc`、相册 `god_album`、点击动作 `click_anim`、礼物动作 `gift_anim`）
    - `POST /api/voice/adult-events`（R18 触摸语音映射）
    - `POST /api/client-texts`
- **CDN 优先、源站回退策略**（按需求实现于 `src/source.ts` `createRemoteFetcher`）：
  - 官方 CDN `https://cdn-re18.game.alesgames.com/`（腾讯云 OverSea_SLT）对中国直连/海外代理均返回 `514 Frequency Capped` 且无 CORS；源站直连正常。
  - 下载器每次**先请求 CDN**（默认 5s 超时）：若 CDN 返回 2xx 直接使用；若返回 HTTP 错误（如 514）或网络/超时异常，**自动回退源站** `https://osawari-re18.game.alesgames.com/`（默认 90s 超时、3 次重试）。
  - 熔断保护：CDN 返回 HTTP 错误（如 514）后 30 秒内直接走源站避免批量下载逐个等待；网络/超时类异常后 120 秒熔断跳过 CDN。`stats()` 记录 `cdnSuccesses`/`originFallbacks`。
  - 源站支持中国直连（单连限速约 25KB/s），经代理 `HTTP_PROXY`/`HTTPS_PROXY`（如 `http://127.0.0.1:11080`）约 345KB/s/连接，下载并发 `mapLimit(..., 6)`。
- **资源未加密**：`spineEncrypt:0`、`manifestEncrypt:false`；`.skel` 为标准 Spine 3.8.99 二进制（pixi-spine `@pixi-spine/runtime-3.8` 直接读取），`.atlas` 明文（页 PNG 原图路径 `res/avatar/hd/...` 均 200），PNG/JPG/MP3/MP4 均原始格式。`gwcrypto.js`（MaskUtil）仅用于游戏 socket 协议，与静态资产无关。

## 2. 关键资产路径映射（源站/CDN 同相对路径）

| 类型 | media-resolve `k` | 远端相对路径 | 本地缓存（相对 `library/`） |
|---|---|---|---|
| Spine 骨骼（立绘/AIChat/CG） | `spine` | `res/avatar/<key>.skel` + `.atlas` + 贴图页（多页支持；AIChat 在 `AIChat/{official,adult}/`，R18 CG 在 `adult/`） | `media/spine/<key>.skel|.atlas` 与同名 PNG |
| 静态立绘 | `figure` | `res/avatar/hd/<name>.png`（或静态 figure 路径回退） | `media/figure/<name>.png` |
| 背景图 | `bg` | `res/comui/story/scene/<scene>_w.jpg` | `media/bg/<scene>.jpg` |
| 相册大图/缩略图 | `cg`（`variant: 'thumb'` 为缩略图） | 大图 `res/comui/aichat/album/<key>.png`；缩略图 `res/comui/aichat/albumAvatar/<key>.png`（含 `adult/` 前缀） | `media/cg/full/...` 或 `media/cg/thumb/...` |
| 剧情/相册视频 | `video` | `res/video/story/[adult/]<name>.mp4` 或相册视频 `res/video/aichat/album/...`（`motions` 中带 `videoKey`） | `media/video/...mp4` |
| 角色语音/触摸语音/剧情配音 | `voice` | `res/m/mp3/<voice>.mp3`（支持 `adult/...` 子路径） | `media/voice/<voice>.mp3` |
| BGM | `bgm` | 先查 `stories/meta.json` `bgmMap`（`'mp3/<key>' -> <真实文件>`）再 `res/m/mp3/<map或key>.mp3` | `media/bgm/<key>.mp3` |
| 音效 | `se` | `res/m/mp3/<se>.mp3` | `media/se/<se>.mp3` |
| 头像图标 | `icon` | `res/i/goods/<icon>.png`（`s_` 前缀互换回退） | `media/icon/<icon>.png` |

`GET /games/osayurrequest/api/media-resolve?k=<kind>&u=<key>&variant=<...>` 首次按需拉取落盘、二次直接命中本地缓存，返回 `{file, url:'library/'+file, ...}`（spine 另含 `skel/atlas/pages` 相对路径）。前端也内置捕获阶段 `error` 监听（`character-view.ts`），本地静态文件 404 时自动调 `media-resolve` 下载并用带时间戳的 `src` 重试（避免浏览器负缓存 404），因此立绘、头像、相册缩略图/大图、语音、剧情资源均可**零预下载即点即看**，也可通过详情页/全局「下载」按钮或 `POST /api/collect`（scopes：`all / portraits / motions / cg / stories / voices`，壳层 `'ui'` 映射为 `'all'`）批量下载。

## 3. 剧本与播放器规则（对齐官方 `story.js`）

- 种子 `library/stories/meta.json`：`npcs`（`npcId -> {npcId, npcName, figure, isStatic}`）、`npcToGod`、`bgmMap`、`godNames`、`sceneCount`（58）、`sceneNames`。
- 剧本 JSON 结构：`{chapterId, sectionId, sectionName, dialogList}`；台词文本在 `row.contents`（字符串数组）；`dialogType`：`'1'` 旁白、`'2'` NPC 对话、`'3'` 黑幕文字、`'4'` 动态漫画。
- `trigger`：
  - `jump`：`triggerParams[0]` 为目标 `dialogId` 字符串。
  - `option`：`triggerParams` 为 `[{id, label, jumpId?, area?, hint?}]`；有 `jumpId` 跳至该 `dialogId`，无 `jumpId` 顺次进入下一行。若 option 带 `area:[x,y,w,h]`（视频像素坐标）且同时有 `video`，则在视频画面上叠加可点击区域热点（按 `object-fit:contain` 比例换算坐标），点击跳分支。
- 剧情动态 CG Spine：`row.spine = ['<key>', 'anim1+anim2', loop01, 'skinA+skinB']`，`row.spineParams = [dx, dy, scale, fadeSec]`。
  - 动作多轨 `+` 叠加播放；皮肤用 `+` 组合，`face_*` 表情皮肤会自动叠加到 `default` 皮肤之上（防止只显示局部表情部件）。
  - 位置按官方公式：`scale = p[2] * (W/1770)`，`x = W/2 + dx*k`，`y = H/2 - dy*k`（`mode:'spine-cg'` 原生坐标定位），并在 CG Spine 显示期间隐藏普通 NPC 立绘层；`spine` 为 `'[stop]'` 时清除。
- NPC 立绘：`figureAnim=[anims, loop01, skins]`、`figurePos=[dx,dy,scale,fade]`、`standPos`（0中/1左/2右）、`npcId` 映射 `meta.npcs`（含 `isStatic` 静态立绘分支）。`scene`/`bg` 切背景双 `<img>` 淡入淡出，支持 `bgm`、`voice`（`voiceVol`）、`se`、`shake`、`fx`（闪光/黑幕过渡）、`video` 播放与 `_alpha` 透明遮罩处理逻辑。
- 前端播放器：
  - `viewer/player.ts` + `viewer/spine-common.ts`：`pixi-spine` 3.8 `SpineStage`（`setInterval` 驱动 `sp.update` 与 `app.render`，规避后台 RAF 降频；`preserveDrawingBuffer:true` 支持截图；`combinedSkin` 合并皮肤；Spine 缓存引用计数 + LRU 淘汰上限 20）。
  - 立绘页签：`Spine` 立绘实时渲染（多皮肤切换）。
  - 动态 CG / AIChat 页签：AIChat 模型支持 5 个部位互动按钮与点击画布骨骼距离判定（`click_head`/`click_oppai`/`click_lower`/`click_leg`/`click_arm`），反应动作结束后自动回待机并随机播放对应部位触摸语音；相册视频模型原生 `<video>` 播放。支持壳层 `<select>` 动作下拉（`setAnimation`）。
  - `viewer/story-player.ts`：完整对白播放器（打字机、语音/BGM/音效独立开关、自动播放、快进至选项/结尾、日志记录与历史语音回放、隐藏 UI、上一句/下一句、进度记忆 `localStorage` 前缀 `osayu-pos-`、预取下一行媒体、播完重播）。

## 4. 构建、刷新与验证

- 重新构建前端模块（不改共享 `app/viewer/app.js`）：
  `node --import tsx -e 'import { buildViewer } from "./tools/build-viewer.ts"; buildViewer({ ids: ["osayurrequest"], shell: false });'`
- 同步最新目录与剧本：页面「同步最新目录与剧本」按钮（`POST /api/discover` → `createDiscoveryService` → `syncCatalogData`），或代码调用 `syncCatalogData(root, fetcher)` 并重新生成 `seed/catalog.json.gz`。
- 验证情况：
  - `npx tsc --noEmit`：0 错误；`npm test`：104/104 通过（其中 `tests/osayurrequest.test.ts` 7 项覆盖种子完整性、幂等 restore、CDN 优先/514回退/熔断、MediaResolver 缓存与路径校验、service 路由校验、profile 路由与筛选）。
  - 新空目录 `initializeGameData` 自动解包种子恢复 162 项角色与 130 篇剧本并写入 `project.json`（`adapter:'osayurrequest'`）。
  - Chrome CDP 真实交互 E2E 12/12 通过、0 页面 JS 异常：目录图标、15007 Spine 立绘画布非空、AIChat 互动与胸部点击触发 `adult/voice_chest_*` 语音播放、相册 MP4 解码（896×1280）、相册原图灯箱（1080px）、角色语音播放（readyState 4）、普通剧情背景与文本、R18 剧情 `adult/r18_025_v2` CG Spine 渲染与换肤、`15007-2` 剧情视频与 3 个区域选项热点点击跳分支。批量 `POST /api/collect`（scope `voices`）实测 25/25 成功、`/api/status` 状态 `ready`。
