# 性感コネクト〜囚われの星乙女たち〜（seicone）适配与技术文档

- 适配目录：`games/seicone/`
- 官方 DMM 入口：`https://play.games.dmm.co.jp/game/seicone_935467`
- 技术栈：Egret（HTML5 Canvas/WebGL，`gamebase.min.js` / `main.min.js`）+ DragonBones **5.5**（`.dbbin` 二进制 + `tex.json` + `tex.png`，部分模型含 `ske.json` 兜底）
- 模块构建：`node --import tsx -e "require('./tools/build-viewer.ts').buildViewer({ids:['seicone'],shell:false})"`
- 种子重建：`node --import tsx games/seicone/tools/build-seed.ts`（`--force` 强制忽略本地场景包与模型动作缓存）

## 1. 资源 CDN、鉴权与加密结论（已实测）

| 项目 | 结论 |
| --- | --- |
| 主资源 CDN | `https://ttg-cdn.ingame.jp/resource/...` |
| R18 场景包 CDN | `https://isekai-x-cdn.ingame.jp/resources/...`（部分未上架/未解锁包在 `/resources-test/`） |
| 鉴权 / Cookie / Token | **完全不需要**，匿名 GET/HEAD 直接返回 `200` / `206`（支持 HTTP Range） |
| IP 地域限制 | **无地域封锁**。中国大陆直连可访问（单流约 350–520 KB/s，并发 6–10 聚合更高），也可走本地 SOCKS5（`127.0.0.1:1080`）回退 |
| 加密 | **无加密**。`verc.ios` 是普通 ZIP（内部 `ver.json` 为明文 JSON）；`config.zz` 也是普通 ZIP（内部 `config.zz` 为明文日文配置 JSON，约数 MB）；图片 PNG/JPEG、音频 MP3、视频 MP4、骨骼 `.dbbin` 均为标准未加密格式 |
| 未解锁剧本 / R18 资产能否全量拉取 | **可以全量拉取**。全部日文剧情文本都在客户端 `config.zz` 里；未解锁 R18 场景包的 `thirdUrl` JSON、`dbbin`、`tex.json`、`tex.png`、台词 `.txt`（含在 JSON `txt.content`）与配音 `.mp3` 均匿名公开，无需通关或好感解锁 |

### 版本与配置入口（`src/source.ts`）
1. `GET https://ttg-cdn.ingame.jp/resource/verc.ios` → ZIP，解压得到 `ver.json`。
   - `ver.variant_lan.jp.cfg['config.zz']` 为 JP 配置哈希（如 `f339ee58`），`ver.variant_lan.jp.skeleton.effect` 有 70 项语言差异覆盖（不影响本适配使用的模型路径）。
2. `GET https://ttg-cdn.ingame.jp/resource/variant_lan/jp/cfg/config.zz?v=<hash>` → ZIP，解压得到 `config.zz`（**JP 日文化完整版**，不要用 `config_jpsh.zz` 审核版或默认中文 `cfg/config.zz`）。
3. `GET https://ttg-cdn.ingame.jp/resource/default.res.json` → 图片资源名到路径的映射（`resources[{name, url}]`，`url` 相对 `resource/`，如 `ui_res/lihui_bg/taiyangshen_bg.jpg`、`ui_res/fuli_yuehui_new/...jpg`）。

### `resources/` 与 `resources-test/` 自动回退
`HeroDatingWelfareSpecialConfig` 中部分 `thirdUrl`（例如 `YH_luoji1` ロキ、`YH_shuishenxuanming1` 水神玄冥）指向 `/resources/` 返回 404，但同样文件名在 `/resources-test/` 返回 200 且为日文台词与完整资产。
`createRemoteSource` 的 `candidateUrls` 自动对 `isekai-x-cdn.ingame.jp` 在 `/resources/` 与 `/resources-test/` 之间互换候选地址依次尝试；下载先走 `hostFetch`（生产环境为 `fetchModuleResource`）直连，全部候选失败后回退 SOCKS5 `socks5h://127.0.0.1:1080`。

## 2. 内容盘点与映射

### 角色目录（79 项）
- **76 位英雄**（`hero-<heroId>`，来自 `HeroConfig` 共 76 项；按 `pinzhi` 映射稀有度 `cai/jin/hong/cheng/zi`）：
  - **立绘页签**：
    - 26 位英雄 `HeroConfig.lihuiSke` 对应 `skeleton/effect/lihui_*` 动态立绘骨骼（`phase: live`，`skeletons` 条目 `kind:'portrait'`，`defaultAnimation` 自动从 `['effect']` 或 `['animation']` 中匹配）；
    - `h.lihui`（初始立绘）、`divineLiHui`（神格立绘）、`halfPhoto || battleLiHui`（半身立绘）；
    - 每个 `HeroSkinConfig` 皮肤的 `lihui || img_lihui` 静态立绘，以及 `dynamicRes` 对应的 `skeleton/effect/pf_*` 皮肤动态立绘（带 `sk.bgRes` 背景图）。
  - **动态 CG / 动态页签**（共 222 个 motion）：
    - **R18 互动场景**：来自 `HeroDatingWelfareSpecialConfig` + `HeroDatingWelfareSpecialTestConfig` + `HeroDatingWelfareConfig` 的 `thirdUrl` 去重后按阶段展开（如 `R18 taiyangshen1 #1`），每个阶段使用其 `stage.dbbinPath`、`texjsonPath`、`pngPath`、`effectCnt` 与 `txt[].content`/`mp3[].path` 组成 `lines`，支持连播、下一句、触摸切动作、原台词语音与 BGM。
    - **MP4 亲密视频**：`HeroIntimacyStorySpecialConfig` 中 `videoRes` 存在且 `<videoRes>.mp4` 在 `ver.video` 中存在（`https://ttg-cdn.ingame.jp/resource/video/<name>.mp4`），约 26 个亲密 MP4（共 29 个 mp4 资产，其余为开场 OP 等）。`Player` 在 `kind:'video'` 时渲染原生 `<video>` 并通过 `media-resolve?k=video` 下载到本地后用 Range 流式播放。
    - **デート特別モデル**：`HeroDatingWelfareConfig` / `SpecialConfig` 中 `resId` 指向 `skeleton/fuli/<resId>` 的 DragonBones 模型（按 `modelRef` 去重）。
    - **战斗 SD 模型**：`skeleton/hero/<resId>`（`stand`、`attack`、`skill`、`victory` 等动作可下拉切换）。
  - **CG 图库**：立绘、皮肤立绘/背景、亲密 CG、デート Lv0–5 静态 CG 等（本地 `file` 路径，首次浏览触发 `media-resolve` 自动拉取，或在 CG 页签批量下载）。
  - **语音**：`HeroDatingWelfareConfig` / `SpecialConfig` 的 `sound`（`yuehui_cv_*` 共 36 个配音）+ 可精确匹配到唯一英雄的 `cv_<n>_<roman><k>.mp3`（84 个）等。
- **3 个总览条目**：
  - `main`（世界剧情与探索）：`DnfPlotConfig` 按区域切分剧本（含 `roleRes` 立绘与 `confirmA/confirmB` 选项）、`JungleExpeditionDialogConfig` 探索剧本、`YxActFairPlayDialogueConfig` 拉斐尔剧情、`StartSceneResConfig` 开场漫画与对话（含 `kaichang.mp4` OP 视频行）、未精确归属的 `cv_*`/`lh_*` 语音与全部 BGM 试听。
  - `goddess`（女神祝福剧情）：`GoddessBlessStepConfig` 按 `taskId`（6 个）分组的剧情（含背景与动态模型）与 `GoddessBlessStageConfig` 台词剧情。
  - `cards`（回忆卡图鉴）：`VideoBaseConfig` 79 张回忆卡 CG 图库 + 按每 20 张切分的图鉴剧情（卡面图 + `desc` 简介）。

### 剧本编译（`src/catalog.ts`）
- 共 **220 篇**纯日文（或少量原配置标记）完整剧本，全部预编译到 `library/stories/<slug>.json` 并打入 `seed/catalog.json.gz`（约 0.21 MB，223 个文件）。
- 支持字段：`bg`（场景背景，cover）、`cg`（全屏完整 CG，contain，避免高竖图裁切）、`figure`（立绘叠加）、`model` + `anim`（DragonBones 舞台模型与动作，含 R18 场景 `effectN` 动作随台词切换）、`video`（剧情内嵌 MP4 播放器行）、`voice`（行配音自动拉取播放）、`bgm`（剧情背景音乐选择器，内置曲目表）、`choices`（选项按钮）。
- 文本清洗去除了配置富文本颜色标签等标记；`third` 场景台词按 `effectCnt` 与台词数比例映射 `effect1 / effect5 / effect9`（若模型只有 `effect` 单动作则自动用 `effect`）。

## 3. 后端接口与存储

- `POST /games/seicone/api/collect`：`scope` 支持 `all / portraits / motions / cg / stories / voices`（`ui/story-ui/catalog` 映射为 `all`），参数 `{id}` / `{ids}`（支持 `'all'`），基于 `acquirePackLock` 返回 `202`，后台并发 4 拉取任务，状态落盘 `state/collect-status.json` 供主进程 `GET /api/status` 查询。任务用 `pack.lock` 存活检测把死掉的 `running` 标记为 `interrupted`。
- `POST /games/seicone/api/discover`（`createDiscoveryService`）：从 CDN 刷新 `verc.ios`、`config.zz`、`default.res.json`、全部场景包 JSON 与模型动作列表，重新编译目录和剧本种子文件并合并到本地。
- `GET /games/seicone/api/media-resolve?k=...&u=...`：
  - `k` ∈ `image | audio | model | video`。
  - `u` 可为资源映射 key（如 `taiyangshen_bg`、外部 URL）或本地库相对 `media/...` 路径（壳层 `<img>`/`<audio>` 404 兜底重试时使用后者）。
  - 落盘位置 `<root>/library/media/...`，返回 `{kind, file: '<media/...>', url: 'library/<file>', ...}`；模型额外返回 `{ske, atlas, pages, armature, animations}`。
  - 模型下载并行拉取 `ske`（失败自动尝试 `ske.json` 兜底）、`atlas`（校验含 `SubTexture`）、`png`（校验 PNG/JPEG magic），原子写入；视频校验 `ftyp` 或非 HTML 大体积字节流。
- 跨进程：POST 在 `background-worker.ts` 执行，GET `/api/status` 与 `/api/media-resolve` 在主进程执行，状态与媒体均通过文件系统共享，适配器缓存注意修改 `src/` 辅助模块后需重启本地服务。

## 4. 前端说明（`viewer/`）

- `dragonbones.ts`：
  - 使用 `@md5crypt/dragonbones-pixi`（DragonBones 5.5 `.dbbin` 二进制直接 `factory.parseDragonBonesData`，`tex.json` 传入 `parseTextureAtlasData` 与 PIXI `BaseTexture`），自管理 `WorldClock.advanceTime` 手动驱动（避免后台标签 RAF 节流问题并主动 `app.render()`）。
  - 注意所有 `.dbbin` 内的 armature `name` 字面量就是 `'armatureName'`（官方转换工具遗留占位名），非解析错误。
  - 三种模型模式 + 一种视频模式：
    - `portrait` / `motion`：隐藏字幕与交互按钮，循环播放指定或默认动作；
    - `scene`：字幕条 + 角色名 + 控制栏（下句、播放/暂停连播、语音开关、触摸切动作、动作下拉与 BGM 下拉），`effectCnt` 分组循环播放 `effectN`；
    - `video` / 含 `video` 且无 `modelRef`：原生 `<video controls>` 与 `.sc-video-cover` 预拉取遮罩。
  - `load()` 内若 `destroy()` 曾移除根节点会重新挂回 host；`load()` 完成调用 `fit()` 与 `app.render()`。
- `story-player.ts`：`StoryPlayer` 内置立绘/背景/CG 分离图层、模型舞台、内嵌 MP4 视频层与点击播放遮罩、台词推进、选项、语音与 BGM（下拉切换），右侧剧本行列表点击跳句。
- `character-view.ts`：捕获阶段 `error` 监听本地 `/games/seicone/library/media/` 404，调用 `media-resolve` 后给 URL 加 `?sc=<ts>` 重新加载（音频在恢复后自动 `.play()` 继续壳层试听）；`MutationObserver` 把 `#role-motions` 下的按钮文本替换为具体动作/视频/R18 标签并加提示 `title`。
- `profile.ts`：`features.presentation: true`（关键，否则立绘区隐藏）；`main` 条目默认路由到 `stories` 页签；内置剧本 `downloaded: undefined` 使「播放」按钮恒可用，CG/立绘/语音即便未预下载也可点开自动拉取。

## 5. 测试

- 单元测试：`node --import tsx --test tests/seicone.test.ts`（种子完整性、全新目录种子恢复与 profile 路由/过滤契约、API 参数校验与 mock 下载缓存/`resources-test` 回退、ZIP 解析、真实 CDN 匿名拉取验证）。
- E2E：`node --import tsx games/seicone/tools/e2e.mjs`（独立临时 `dataRoot` 由宿主自动恢复种子、测试端口 8798、Chrome :9333 独立临时标签页并在结束时关闭标签页/服务器/清理临时目录）。

### 踩坑与验证结论（2026-12-27）
- PIXI 7 渲染器在 CSP `script-src 'self' 'wasm-unsafe-eval'`（不允许 `unsafe-eval`）下必须首行 `import '@pixi/unsafe-eval';`，否则 `new PIXI.Application` 抛 `Current environment does not allow unsafe-eval...`（壳层 catch 后显示「立绘加载失败」）。
- 视频拉取下载期间不要 `disabled` 播放按钮（用户/自动化点击会被吞导致不触发自动播放），改为在 `.sc-video-cover` 遮罩上监听 click 记录 `wantAutoPlay` / `videoWantPlay`，下载完成后自动 `video.play()`。
- E2E 实测结果：`npx tsc --noEmit` 0 错、`npm test` 114/114 通过、`games/seicone/tools/e2e.mjs` **17/17 通过、0 未捕获 JS 异常**（覆盖全新 dataRoot 种子恢复 79 角色/220 剧本、静态立绘按需拉取、动态立绘 DragonBones 画布、R18 动态场景原台词与下句切换、MP4 亲密视频真实播放、StoryPlayer R18 模型/文本推进与内嵌视频行播放、后台 `collect` 语音拉取与壳层语音试听播放）。
