# 神刀戦姫R（カミプリ / kamipuri_r）调查与适配文档

## 1. 资源与鉴权调查结论

- **DMM 游戏页**：`https://play.games.dmm.co.jp/game/kamipuri_r_369587`（需要 DMM 登录 Cookie）。
- **前端框架**：自研 Canvas/PIXI WebGL 引擎（官方 `app.min.js` 非压缩混淆、函数与原型方法名可读）。剧本资源格式为自定义 JSON 数组结构（`dic` 字符串/立绘配置表 + 每页的 `texts/names/bgs/charas/bgms/voices/others` 平行索引数组），**不加密**。
- **资源 CDN（核心资产源）**：`https://tcd3-master-front.tencross.site/res/`
  - **零鉴权**：无需 DMM Cookie、`owner_user_id`/`owner_user_token` 或任何签名参数，直接 HTTP GET/HEAD 200 匿名下载。
  - **无地域 IP 封锁**：中国大陆直连（CHINANET 116.9.x.x）与 Cloudflare 节点均 200，下载立绘部件、语音、MP4 全部直连成功。
  - **无加密**：立绘身体是 `chara_bodies/<STAND>/bodyXX.webp`（含 `_r.webp` R18 裸体版本），表情部件在 `chara_faces/<STAND>/` 或按 `app.min.js` `CharacterImage`/`URLFilter` 定义的面片坐标拼合；静态 CG 为 `bg/*.webp`、`chara/<STAND>/<hash>/zengi/*.webp`；动态 H/CG 场景为 `chara/<STAND>/<hash>/{1.mp4,2_loop.mp4,3_loop.mp4,4.mp4,5_loop.mp4}`（普通 mp4 开场段 + `_loop.mp4` 循环段）与主线/回忆剧情 `movie/<CHAPTER>/<hash>/{...mp4, zengi/*.webp}`；语音为 `.mp3`。
- **业务目录 API（仅枚举目录需要，非下载鉴权）**：
  - `https://tcd3-master-front.tencross.site/api/...`（如 `quest/getQuestGroup`、`quest/getQuestStory`、`chara/getCharaGroup`）需 POST 参数 `owner_user_id` 与 `owner_user_token`（请求体字段，不依赖 Cookie，空 `game_token` 亦可）。
  - 账号可通过官方客户端访客注册接口匿名注册获得（无实名/无付费门槛），且剧本、媒体文件本身均不校验任何 token。
  - **未解锁剧本与主线/分歧结局**：剧本 JSON 位于 `res/script/<dir>/<base>.json`（如 `main07/main07_04_BAD_END_01.json`），按路径即可直接匿名拉取，完全不受账号进度解锁状态限制；官方目录 API 未列出的未实装/未解锁章节（如 `main09` 当时 404，但 `main02..main08` 全量及 `RIINE_*` 各 R18 版本均匿名 200）也可通过路径枚举发现。
  - **官方引用的小瑕疵**：抽样 3,928 个剧情语音 URL 有 3,925 个 200（99.92%），极个别 mp3（如 `event002_05_NONOKA_002.mp3`）官方服务端本身就 404，官方客户端也有 `onVoiceLoadError` 跳过逻辑，我们同样做失败跳过不阻塞播放。

## 2. 实现结构（`games/kamipuri_r/`）

- `game.json`：`id: 'kamipuri_r'`，元信息。
- `src/constants.ts`：`GAME_ID`、`RESOURCE_BASE`、`SCOPES`、`collectionScope`、`resUrl`。
- `src/parse.ts`：`parseScript` 把官方平行索引数组压缩为演出步骤 `rows`（背景、视频 `video`、立绘数组 `ch`（含 `k,b,br,e,l,h,rb,p,s`）、台词 `text/name`、语音 `voice`、BGM `bgm`、SE/循环 SE、闪白 `flash`、分歧 `choices`），并提取 `cgImages`/`videos`/`voices`/`standCounts`/`faceCombos`/`r18Script`。`figurePortraitSpec`/`parsePortraitSpec` 定义 `k|b|br|e|l|h|rb` 编码，`voiceResPath` 精确复刻官方 `URLFilter.prototype.voiceInStory`。
- `src/portrait.ts`：`buildStandInfo` 从官方 `app.min.js` 的立绘参数（`stand_layout`/`c/p` 与 atlas 部件坐标）与 `chara_faces`/`chara_bodies` 生成 `metadata/stands.json`；`resolvePortrait` 用 `sharp` 将身体（R18 `rb=1` 时优先 `_r.webp`）与脸/眉/眼/唇差分部件按官方偏移合成 WebP，带并发锁与磁盘缓存。`getStandBinary` 会把身体与图集缓存到 `cache/stands/<stand>/`。
- `src/media.ts`：`resolveMedia`（portrait / image / video / audio / icon）把公开 CDN 资源下载/合成到 `library/media/...` 并原子写入；支持传 `u = media/...` 通过 `metadata/asset-map.json` 反查远程地址（供查看器 `<img>` 自愈下载本地缓存）。`collect` 支持 `all/portraits/cg/motions/stories/voices` 范围、进度写入 `state/collect-status.json` 并持久化 `downloaded` 标记。`media.ts` 的 image 前缀允许 `bg/ chara/ movie/ effect/ frame/ ui/ adventure/`。
- `src/index.ts`：`createService` 处理 `GET /api/media-resolve`、`GET /api/icons`（返回种子内置 `metadata/icons-data.json` 的头像 data URI 字典）、`GET /api/status`、`POST /api/collect`（202 立即返回、后台运行、包锁 409 防重入、异常收敛为 `state:'failed'`）；`initializeData`/`restoreSeed` 释放 `seed/catalog.json.gz`（`wx` 不覆盖用户已下载文件）。
- `tools/build_seed.mjs`：离线抓取并编译种子（依赖临时目录 `Temp/kamipuri_inv` 的 API 目录缓存与 425 篇原始剧本 JSON，若目录失效需重新按调查脚本抓取）。种子含 **64 个图鉴条目**（36 位角色立绘组、主线剧情合集、活动/回忆合集与常登场 NPC）与 **425 篇剧本**（主线第 1–8 章含未解锁 R18 章节与第 7 话 BAD END 分歧、角色 H1/H2 R18 与非 R18、活动/回忆全量），以及 **51 个内联头像 data URI**（`metadata/icons-data.json`，避开浏览器并发请求池与本机/代理直连限制），gz 约 **5.46MB**。
- `viewer/`：`entry.ts` 同步 `CharacterVault.register('kamipuri_r', ...)`，并实现壳层静态 `<img>/<audio>` 自愈：头像优先直接换成本地种子内联的 `data:image/webp;base64,...`（零网络、立即渲染，配合捕获阶段 `error` 监听、初始化扫描与短时 `MutationObserver` 覆盖壳层 `ne()` 重绘替换 DOM 的时序）；静态 CG 等其它媒体经 `media-resolve` 下载到本地后指向本地 `library/media/...`（加 `?heal=` 破坏失败缓存）。浏览器内不直接播放 CDN MP4（用户网络/代理环境下直连 CDN 可能失败或卡顿），视频统一走 `media-resolve` 落盘后用本地支持 206 Range 的 `sendFile` 播放。
  - `player.ts`：动态 CG 视频播放器（经本地 `media-resolve` 缓存 MP4，支持 `sources` 多阶段切换，`_loop.mp4` 循环，动作下拉框同步）。
  - `story-player.ts`：舞台渲染（背景图/MP4 视频、按 `stands.json` 官方坐标放置立绘）、语音/BGM/SE/循环 SE 混音、分歧跳转（`targetMap` 映射到本地剧本文件并更新 `#story-title`）、回放记录、自动播放、上下篇跳转下拉框、内置 `StoryControls` 页脚（`this.root.append(this.controls.element)` 必须手动挂载）。
  - `profile.ts`：`roleContent` 按 `character.storyIds` 顺序映射到本地已内置故事；立绘条目无 `.model` 时壳层用 `<img id="role-art">` 直接展示静态合成立绘。

## 3. 验证命令与结果

- 类型检查：`npx tsc --noEmit`（0 错误）
- 单测：`node --import tsx --test tests/kamipuri_r.test.ts`（4/4 通过）
- 全量测试：`npm test`（126/126 通过）
- 端到端：`node --import tsx games/kamipuri_r/tools/e2e.mjs`（15/15 通过，0 JS 异常、0 console.error；测试使用独立临时 `dataRoot` 与临时 Chrome profile，截图存至 `parsed-data/kamipuri_r-e2e-shots/`）
- 修改 `viewer/` 后需重新构建单游戏包：`node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; buildViewer({ ids: ['kamipuri_r'], shell: false });"`（不修改共享 `app.js`）。
