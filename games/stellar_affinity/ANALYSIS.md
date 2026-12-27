# 星欲コネクト（Stellar Affinity）适配与技术文档

- 游戏入口：https://play.games.dmm.co.jp/game/stellar_affinity_29875346 （EROLABS 出品，Unity WebGL，竖屏 1:2 画面比例）
- CLH 适配目录：`games/stellar_affinity/`，adapter id：`stellar_affinity`
- 种子：`games/stellar_affinity/seed/catalog.json.gz`（约 3.56 MiB，含 `cg-map.json`）

## 1. 鉴权、IP 限制与加密结论

- **业务 API 需鉴权，但适配完全不需要业务 API**：所有剧情、台词、角色、相册/动态 CG 目录都来自公开 CDN 上的静态配置表。
- **CDN 完全匿名公开、无地域 IP 限制、不加密**：`https://patch.erolabs.h2.himefun.com/NEWSYSTEM/WebGL/`
  - 无需 Cookie、Token 或 Referer，直连即可拉取全部 AssetBundle（`.ab`）、动态 CG MP4（`video/<id>.mp4`）与 BGM MP3（`bgm/<name>.mp3`）。
  - **未解锁剧情全部可拉取**：主线（含未解锁章节）、全角色羁绊/成人回想（R18）、日常好感、活动剧情均打包在公开配置表 AssetBundle 内（`db_dialoguequery.ab`、`ja_dialoguequery.lua` 等），客户端不做服务端逐行解锁校验。
- **网络特性**：CDN 边缘节点对未命中缓存的文件（`X-Bdcdn-Cache-Status: TCP_MISS`）回源限速明显（约 15–170 KB/s，偶发单连接停滞）。因此 `src/media.ts` 的 `downloadToFile` 实现了：
  - 固定 `.part` 临时文件 + HTTP `Range` **断点续传**（服务端返回 206 时追加写入；416 时清空重下；200 时覆盖）；
  - BGM 单次尝试超时上限 90 秒、最多 6 次重试，bundle 最多 4 次；
  - 全局下载并发槽限制 + `mediaInflight`/`downloadInflight` 同资源去重。

## 2. 资源格式与解包

- **Spine 立绘**：`data/<spineId>_skeletondata.ab`（如 `h00001` -> `data/h00001_skeletondata.ab`），含 Spine **4.2** 二进制 `.skel` + `.atlas` + Texture2D 页面。用 `@esotericsoftware/spine-pixi-v7`（4.2.120）直接播放。track 0 为身体动作（如 `stand01`），track 1 为表情动画（`face_normal01`、`face_01`..`face_04`、`face_hot01` 等）。
- **静态立绘 NPC**：`data/<id>.ab`（`h3xxxx` 系列），导出 Sprite/Texture2D PNG。
- **静态 CG 与背景**：统一在 `ui/cg_<name>.ab`（精确映射见 `metadata/cg-map.json`，共 284 项），按 Texture2D 名精确提取 PNG（尺寸 512x1024 竖图）。`bg9999` 为纯黑转场图（4310B，RGB 全 0，属官方正常数据）。
- **动态 CG 视频**：直链 `${CDN_BASE}video/<name>.mp4`（512x1024 H.264 MP4，可直接浏览器播放）。
- **BGM**：直链 `${CDN_BASE}bgm/<name>.mp3`（如 `bgm_209.mp3` 2,382,410B ID3 MP3；`bgm_000` 表示停止 BGM，不请求）。**注意 BGM 不在任何 AssetBundle 内**，拼错根路径（缺 `/NEWSYSTEM/WebGL`）会返回 404。
- **语音与音效**：
  - `audio/bundleinfo.ab` 的 MonoBehaviour 含 `bundleNames`（562 个）与 `content`（5,513 项 `m_AssetName` -> `m_IndexBundle` 索引），涵盖 `voice_dialogue`（4,534 条剧情语音）、`sound`（785）、`sound_dialogue`（194）。
  - 解包对应 bundle 中 AudioClip（AAC）导出 `.m4a`，浏览器 `<audio>` 原生可播；索引缓存在 `state/audio-index.json`（小写 clip 名为键）。
  - 部分通用语音（如 `cv_h000_life_01`）与未实装角色语音未配信/不在映射中，播放器静默跳过不阻塞文本。
  - `se` 映射覆盖 941 个音效键（`sound` + `sound_dialogue`），剧本中出现的音效 100% 命中。

## 3. 剧本与角色数据

- 使用 `tools/seed_builder.py`（`tools/luatable.py` / `lparse.py` 解析 Lua 5.3 编译表及文本 Lua）离线编译：
  - **28 张卡片**：26 个实装/未实装角色 `h00001`..`h02501`（按 `int(Portrait[1:4])` 去重，`hplayerquery` 过滤 `1<=ID<=26`）+ `main`（主线 102 篇）+ `other`（活动 146 篇）。
  - **809 篇内置剧情**：羁绊回想/成人回想 511、日常好感 50、主线 102、活动 146；其中成人 R18 87 篇。全部无需解锁。部分日常/支线归属无独立卡片的角色（如未实装角色 `h00201`）归入主卡或按官方 `Group` 分组展示。
  - **40,901 行文本**：38,268 行官方日文（`ja_dialoguequery.lua`）+ 官方繁中对照（`label`/`labelZh` 分支亦优先用日文 `Branches` 合并官方繁中）。纯舞台指令行（无文本/分支/视频/语音）在 `load`/`next`/`prev` 时自动跳过并保留状态累积。
  - **立绘槽位状态模型**：`c1`/`c2` 仅当行内出现 `Char1Spine`/`Char2Spine` 时更新/显示（官方每行显式列出在场立绘，CG 演出期间省略即隐藏）；`bg` 与 `music` 跨行持久；`video` 动态 CG 跨行持久（后续非 `bg` 行继续播放），当新行指定 `bg` 且未指定 `video` 时自动结束并隐藏视频。全部状态在 `precomputeStates` 预计算为快照，支持任意行 O(1) `goto` 跳转。
  - **分支跳转**：`branches` 含 `label`/`labelZh`/`order`（目标 `Order` 号，经 `orderToIndex` 解析），分歧点拦截普通 `next()` 前进，必须点击分支选项。另有 `NextOrder` 字段支持非线性 `order` 跳转。
  - **CutScene 说明**：部分主线行有 `CutScene: 'c00401_01_cutscene'`（51 个 `data/<name>_cutscene.ab`），内容是 Unity Timeline + Cinemachine 镜头轨道 + Spine 状态轨道的组合预制体（非单 Spine/MP4），当前版本不在线渲染 Timeline，作为过场指令自动跳过，不阻断剧情文本与后续立绘/BGM/视频。

## 4. 播放器与 Viewer 实现

- 采用 CLH 标准 `createService` / viewer profile 契约，独立构建：`buildViewer({ ids: ['stellar_affinity'], shell: false })`（不修改共享壳 `app/viewer/app.js`）。
- `viewer/player.ts`（`StellarPlayer`）：同时服务角色立绘页、动态 CG 内联预览与放大鉴赏弹窗。支持 `kind==='video'` 的 `<video>` 播放（带「开启声音」按钮）与 Spine 立绘（track 0 身体 + track 1 表情，角色页生成 `.sa-face-btn` 表情切换按钮），`activePlayers` 导出供测试断言。
- `viewer/story-player.ts`（`StellarStoryPlayer`）：
  - 舞台采用游戏原生 **1:2 竖屏比例**（`width: 316px, aspect-ratio: 1/2`），背景全图不裁切、动态 CG 满幅铺满，上方角色立绘使用每槽独立 Pixi WebGL 应用，**按槽位独立的序号锁 `slotSeq.c1` / `slotSeq.c2`** 防止双人立绘异步加载互相取消。
  - 坐标映射：官方 `Char1X`（`x`，双人典型 ±200）映射 `(0.5 + x/1440)*w`，`Char1Y`（默认基线 -800）映射脚部基准高度，`sx` 正负控制左右镜像翻转；track 0 播 `anim`，track 1 播 `face`。
  - 语音 `voiceAudio`、循环 BGM `bgmAudio`（视频播放时自动压低音量至 0.15）、单发音效 `seAudios`；支持日/繁切换、语音重播、自动播放、跳到下一分歧、语音/BGM 开关、隐藏界面、回顾列表、键盘快捷键、位置记忆（`positionKey`）与完整 `destroy()` 释放。
- `viewer/entry.ts`：
  - 顶层同步 `CharacterVault.register('stellar_affinity', ...)`。
  - **图片自愈**（`/library/media/(cg|npc|icons|thumbs)/...`）：捕获阶段 `error` + MutationObserver + 定时扫描转调 `/api/media-resolve`，小头像优先用 `/api/icons` 的 data URI。**已修复无限重载问题**：赋完本地 URL 后记录 `img.dataset.saHealedSrc`，后续扫描跳过同一 `src`，不再反复添加时间戳查询串。
  - **语音页播放**：捕获阶段拦截 `.voice-choice` 点击，先调 `/api/media-resolve?k=voice&u=<stem>` 解包再赋给壳 `#role-voice-player`，再次点击可暂停并同步 `aria-pressed`。

## 5. 构建与验证

```bash
# 重新生成种子（复用 .tools/stellar_seed_cache 缓存，含物化到 parsed-data）
node --import tsx games/stellar_affinity/tools/build_seed.mjs

# 独立构建 viewer（不碰共享壳）
node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; console.log(buildViewer({ ids: ['stellar_affinity'], shell: false }));"

# 单元测试 + 全量回归
node --import tsx --test tests/stellar_affinity.test.ts
npm test

# CDP 浏览器 E2E（独立 Chrome profile 与随机调试端口，不碰用户浏览器）
node --import tsx games/stellar_affinity/tools/e2e.mjs
```

- **结果**：`npm test` **144/144 通过**（含新增 `tests/stellar_affinity.test.ts` 4 项）；E2E **21/21 通过、0 未捕获 JS 异常、0 console.error**。
- **截图证据**（`parsed-data/stellar_affinity-e2e-shots/`，均已人工查看确认）：
  - `01-catalog.png`：28 角色/合集卡片与头像全部显示。
  - `02-portrait-spine.png` / `03-portrait-face.png`：立绘 Spine 渲染与表情差分切换。
  - `04-inline-motion-video.png` / `05-motion-dialog.png`：动态 CG MP4 内联预览与放大鉴赏播放。
  - `06-cg-dialog.png`：静态 CG 画廊与大图弹窗。
  - `07-voice-playing.png`：语音解包 `.m4a` 播放。
  - `08-story-start.png` / `09-story-spine-voice.png`：竖屏月夜森林完整背景 + Spine 立绘 + 日文台词 + 语音/BGM 播放。
  - `10-story-video-cg.png`：剧情插入动态 CG MP4 满幅播放；`11-story-bg-return.png`：切换新背景后视频正确结束。
  - `13-story-branches.png` / `14-story-zh-branch.png`：双选项日文分支按钮（`先輩！` / `イスナ！`）、分歧拦截与跳转到目标 Order 42，以及繁中文本/说话人显示。
  - `15-story-two-characters.png`：双人立绘场景（`h01301` + `h00501`）同时渲染、站位与朝向正确。
