# AgentX（エージェントX）适配技术文档

> DMM 页面：`https://play.games.dmm.co.jp/game/agentx_874563`
> 状态：**已完成适配并全量实测通过**（`adapter` 模块目录 `games/agentx/`，无需 DMM 登录态/Cookie/token，可拉取全部未解锁剧情）。
> 资源与剧本**完全匿名公开、CDN 不限 IP、主资源未做不可逆加密**，轻度 XOR / zlib / LZ4 混淆均已实测秒解。

## 1. 前期调查结论（鉴权 / IP / 加密）

### 1.1 资源下载是否需要鉴权？能否拉未解锁剧本？
- **不需要任何鉴权**。资源托管在公开 Amazon CloudFront：`https://d22ykrhmyy3ft0.cloudfront.net/`，路径前缀 `axassetDMM/`。
  - 版本清单：`GET https://d22ykrhmyy3ft0.cloudfront.net/axassetDMM/WebGL/version.json`
    实测匿名直连返回 HTTP `200`，解出 `version = 649`、`assetBundleMetadatas` 共 **715** 个 bundle（含 `{hash, fileSizeInMB, dependencies, rawChecksum}`）。
  - AssetBundle URL：`https://d22ykrhmyy3ft0.cloudfront.net/axassetDMM/WebGL/<logicalName>`（`?abh=<hash>` 只是客户端缓存破坏参数，**不带 `?abh` 也返回 200**）。
  - 主数据 MasterMemory：`GET https://d22ykrhmyy3ft0.cloudfront.net/axassetDMM/master-data.bytes`（匿名 200）。
  - 剧本（ADV）与角色/羁绊/HS 映射全部打包在上述公共 bundle 与 `master-data.bytes` 中，**客户端只根据解锁状态隐藏 UI 入口，服务器不下发按账号过滤的剧本**。因此未解锁的主线、好感/羁绊、H 剧情、私密聊天全部可以离线提取与直接播放。
- 业务 API / DMM 登录只用于存档同步与抽卡结算，本适配**完全不调用任何业务 API**，也不需要账号 Cookie。

### 1.2 CDN 是否限制 IP？
- **不限制 IP，且大陆直连可达**。
- 测试环境公网出口 `116.9.107.36`（广西梧州，CHINANET `AS4134`）用 `ProxyHandler({})` / 无代理 curl 直连 `d22ykrhmyy3ft0.cloudfront.net` 全部 `200 OK`（无地域封锁、无 Referer/Origin 校验、无 Cookie/签名 URL 要求）。经日本代理访问同样 `200`。
- 适配默认直连（`config.ts` 的 `defaultProxy()` 为 `null`）；如本机网络异常，可通过环境变量 `AGENTX_PROXY=http://...`（或空字符串强制直连）覆盖。

### 1.3 资源是否加密？解密难度如何？
**难度极低（全部已自动化解包）**，没有自定义强加密或专有混淆容器：

| 对象 | 存储/加密方式 | 解密方式 | 实测结果 |
| --- | --- | --- | --- |
| `version.json` | 逐字节 XOR `i % 63`（注意不是 zonenova 的 256 周期或 `i&0xff`） | `bytes(b ^ (i % 63) for i, b in enumerate(raw))` 后 UTF-8 JSON | 得到合法 JSON（`version=649`、715 bundles） |
| `master-data.bytes` | 外层标准 `zlib`；内层 MasterMemory（msgpack 表目录 + 各表列数据 LZ4 block 压缩） | `zlib.decompress` 后按 MasterMemory 结构流式解析表目录，只解所需列，列内 LZ4 block 解压后逐行 msgpack 解码 | `character_info` 等核心表与全量剧本参数完整解析 |
| AssetBundle 本体 | 标准未加密 UnityFS（Unity 2022 WebGL，纹理为 ASTC/RGBA 格式 `fmt 29` 等，UnityPy 自动解码） | Python UnityPy 直接 `load` 读取 | 立绘 PNG（2048×2048 RGBA）、静态 HCG/背景 PNG（1920×1080）导出无损 |
| Spine 立绘 | TextAsset 二进制 `.skel`（Spine **4.1.24**）+ `.atlas` + `Texture2D` | 导出 `.skel` / `.atlas` / `.png` 静态文件，浏览器端用 `@esotericsoftware/spine-pixi`（含 spine-core `4.1.56`）原生解析 | `4001.skel` 88 attachments 解析通过，`1_idle` / `1_hurt` 动作正常 |
| 动态 CG 循环 / 剧情内视频 | `CharVideo` 的 TextAsset 即**裸 WebM 文件**（EBML 头，1440×806） | 直接写出 `.webm` 字节，浏览器 `<video>` 原生解码（含循环 loop / 收尾 end） | `4001_HCG1_loop.webm` 正常播放、循环正常 |
| 必杀 Cut-in / 招募登场视频 | TextAsset / VideoClip 对应的 MP4 | 导出 `.mp4`（或直读 TextAsset 裸 MP4 字节） | `<video>` 原生播放 |
| 角色语音 / BGM / SFX | `AudioClip`（AAC 编码） | UnityPy `obj.samples` 直接导出，字节以 `ftypmp42` 开头 | 写为 `.m4a`，浏览器 `<audio>` 原生播放（如 `4001_gacha.m4a` 14.15s） |

## 2. 资源清单与映射结构

版本 `649` 中 715 个 bundle 覆盖多语言与日期增量。适配只关心日服/简中资源及核心表现资源，在 `src/media.ts` 通过 `metadata/ax-asset-maps.json`（内部键名 `maps`，由 Python `assetMap` 命令从各逻辑 bundle 的 Container 路径推导）维护 10 张映射表（值统一为 `[bundleLogicalLower, assetName]`）：

| 映射表 | 键示例 | 数量（当前构建） | 对应 bundle 命名与导出产物 |
| --- | --- | --- | --- |
| `icon` | `3001`, `4001` | 63 | `charicon/0` 内 `Sprite`/`Texture2D` -> `library/media/img/<key>.png` |
| `spine` | `4001_1`（模型 modelKey） | 58 | `charspine` 系 bundle -> `media/spine/<stem>/<stem>.skel|.atlas|.png`（每角色基础立绘模型 `<cid>_1` 含 `1_idle`、`1_hurt`） |
| `bg` | 剧情背景键（如教堂等） | 203 | 背景 bundle -> `media/img/<key>.png` |
| `hcg` | `4001_HCG1_001` … `4001_HCG2_005` | 209 | 静态 HCG 差分图（`fmt 29` RGBA 1920×1080） |
| `hubcg` | `3001011`, `3001012`, `4001_Agent_Hub` | 94 | 私密聊天结局奖励 CG / Hub 卡面 CG |
| `banner` | `400101`, `400102` | 52 | 卡面横图 |
| `vo` | `4001_intro`, `4001_event_210_09` 等 | 4107 | `audio/vo/*` 多 bundle，每个语音 bundle 可含 200+ AAC `AudioClip`（附 `emotionPrompt` 日文台词提示 TextAsset），按 bundle 批量解出 `.m4a` |
| `sfx` / `bgm` | `AVGNormal` 等 | 91 / 9 | 音效与 BGM（AAC -> `.m4a`） |
| `video` | `3001_cutin`, `4001_HCG1_loop`, `4001_HCG1_end`, `4001_HCG2_loop`, `4001_gachagot` | 180 | `charvideo/*` bundle：`_loop`/`_end` 为 WebM 循环动态 CG，`_cutin`/`_gachagot` 为 MP4 视频 |

### 角色与动态 CG 分布
- 共 **41 名角色**（`3xxx` 10 名 + `4xxx` 31 名等，`index.json` 另加 `id='main'` 的总览卡片共 **42 卡片**）。
- 所有 41 名角色均有 `<cid>_cutin` 视频；其中 **26 名**角色拥有 `_HCG1_loop/_end`、`_HCG2_loop/_end` 等动态 HCG 循环视频（目录中 `motions` 数组直接携带 `mediaType:'video'` 与 `videoKey`，供壳层 `Player` 与原生内联舞台直接调用）。

## 3. 剧本编译与未解锁剧情覆盖

剧情相关数据源（均在匿名可下载的 bundle 内）：
- `master-data.bytes` 中的 `character_info`（41 名角色日文名/简中名、图标等）、`only_sex_group_info` 与 `only_sex_info`（H 场景分组与脚本行）、`memory_info`（羁绊剧情，含 H 切り込み/场景引用）、`character_demo_info`（角色登场/序章/幕间等）。
- `avg` 剧本 bundle 与 `lang/0`（或语言文本字典）：提供**日文原文 + 简体中文官方翻译**双语文本与舞台指令（`Background` / `ClipKey` / `Character` 立绘位置 / `Voice` / `BGM`）。

### 种子内置剧本（`seed/catalog.json.gz`，约 0.96 MB，363 个文件）
共 **360 篇**完整编译剧本全部预编译内置（无需任何下载即可打开文本）：
- 序章 `prologue`：**2 篇**
- 主线 `main`：**107 篇**（如 `g-20101`「第1章 第1话」第 3 步有 `4001`（x=460）、`4005`（x=1460）双立绘同框）
- 角色羁绊/好感 `bond`：**138 篇**
- 支线 `side`：**22 篇**
- 成人 H 剧情 `h`：**51 篇**（全部未解锁可播，如 `g-400101`）
- 分支私密聊天 `chat`：**40 篇**（如 `c-300101`「夜明け前のスコープ」/「黎明前的瞄准镜」）

总计：`2 + 107 + 138 + 22 + 51 + 40 = 360` 篇剧本 + 41 角色 + `index.json` 目录，恰好 `363` 个 seed 文件。

### 舞台规则要点（从剧本数据与 bundle 实测得出）
- **H 场景无 Spine 立绘布局**：全部 51 个 H 分组的 `Transitions` 字段均为空列表，官方 H 场景仅由 HCG 静态差分背景（`Background` 如 `4001_HCG1_001`，切换表情/姿势差分）+ `ClipKey` 循环 WebM 视频（`4001_HCG1_loop`）+ 对话/语音/BGM 组成。因此 ADV 播放器遇到 `bg` 步骤铺全屏 PNG、遇到 `video` 步骤铺循环 `<video>`（对应 `_end` 视频则非循环播一次并衔接下一句），不绘制立绘 slot。
- **主线/羁绊/序章剧情有 Spine 立绘**：`slots` 携带 `{ stem: '<cid>', modelKey: '<cid>_1', x }`，支持多角色同屏、位置映射（1920 舞台坐标）与平滑切换。
- **私密聊天为分支 DAG**：节点含 `text/textZh`、`gallery`（内嵌结局 CG 气泡图）、`next` 或 `options[]` 分支选项，以及结局 `rewardCg` 集合；聊天播放器支持分支点选推进、结局 CG 缩略图栏与大图灯箱预览。

## 4. 代码结构与宿主契约

- 目录：`games/agentx/`
  - `game.json`：`{ id:'agentx', name:'AgentX', label:'エージェントX', version:1 }`
  - `src/config.ts`：CDN 基址（可用 `AGENTX_CDN_BASE` / `AGENTX_PROXY` 覆盖）、核心 bundle 逻辑名常量
  - `src/source.ts`：带磁盘缓存与原子状态写入的 bundle 下载、`ensureBundle`、并发池 `mapPool`、`readJson/writeJson`
  - `src/unity.ts`：Python 持久 worker 池（`serve` JSON 行协议，`unref()` 子进程与 stdio，`closeUnityWorkers()`）
  - `python/unity_export.py`：UnityPy worker 实现 `ping` / `versionInfo`（XOR 63）/ `parseMaster`（zlib + MasterMemory + LZ4）/ `parseScript` / `assetMap` / `image` / `spine` / `audio` / `video`
  - `src/story.ts`：ADV 与分支聊天剧本编译（双语、立绘槽位、HCG 图片/视频步骤、语音/BGM 引用）
  - `src/catalog.ts`：`syncCatalog` 构建 `library/index.json`、角色信息（`portraits` / `cg` / `motions` / `voiceKeys` / `voices` / `bio` / `nameZh`）、预编译 stories 与种子打包/恢复（`writeSeedArchive` / `buildSeedFiles`），并复制 `metadata/` 供 viewer 查询
  - `src/media.ts`：`resolveMedia(root, kind, key)` 支持 `spine`（映射 `portrait`）、`image`、`icon`、`voice`、`bgm`、`video`；图片按 bundle **串行队列 + 同 bundle 多图批量一次解包**（避免 24 个并发 Python 进程同时解析同一个 63 头像的 `charicon/0`）
  - `src/collect.ts`：批量下载任务（`all / portraits / cg / motions / voices / stories / ui / story-ui / catalog`），按 bundle 聚合语音批量解包，进度写 `state/agentx-status.json`（含 `pid` 与锁检测，`running` 异常退出自动标 `interrupted`）
  - `src/index.ts`：标准命名导出 `createService`（`/api/status`、`/api/media-resolve`、`POST /api/collect` 202 + `acquirePackLock`）、`createDiscoveryService`（`POST /api/discover` 强制同步最新版本与剧本并重建种子/缓存）、`extract`、`initializeData`（离线从种子恢复 `library/index.json` 与各 `library/stories/*.json` 及 `metadata`），默认导出聚合 adapter。`closeUnityWorkers` 额外具名导出供测试收尾。
  - `viewer/`：
    - `entry.ts` / `profile.ts`：顶层同步 `CharacterVault.register('agentx', profile)`；`roleContent(library, character)` 返回 `portraits / cg / stories / voices / motions`；合法 section 为 `presentation / stories / voices`
    - `player.ts`：`AgentXPlayer`（兼容壳层原生立绘 `Player` 契约与动态 CG `Player` 契约：立绘 Spine 4.1 自绘 RAF 循环 + 右上角动作下拉；video 模式输出 `<video controls autoplay loop=!/_end$/>`，并在内联动态 CG 舞台隐藏空的 `#inline-motion-controls`；`destroy()` 会完整移除自身 `viewport` 与 `<video>` 避免壳层重建时残留空白播放器）
    - `story-player.ts`：1920×1080 缩放舞台 ADV 播放器（背景图 / WebM·MP4 视频 / 多槽位 Spine 立绘与显隐 / 语音 / BGM / 简中·日文切换 / 自动播放 / 回顾 / 进度跳转）
    - `chat-player.ts`：分支气泡聊天播放器（头像统一走 `resolveMedia('icon', ...)` 并在头像加载完成后回填已渲染气泡；气泡内嵌 CG 图点击放大；顶部结局 CG 缩略图条与灯箱）
    - `spine41.ts`：复用 `zonenova` 验证过的 Spine 4.1 加载器（`@esotericsoftware/spine-pixi` 配套嵌套 `spine-core@4.1.56` 的 `TextureAtlas` + `SkeletonBinary` 解析 4.1.24 `.skel`，`SpineTexture.from(baseTex)` + `page.setTexture` 注入贴图页，`placeSpine` contain 布局）
  - `viewer/styles.css`：玩家/聊天/舞台样式（宿主仅对独立游戏目录自动加载 `viewer/styles.css`，未修改共享壳 `app/viewer/app.js` 或 `app/viewer/index.html`）
  - 构建：`buildViewer({ ids: ['agentx'], shell: false })` 生成 `games/agentx/dist/module.js`（未改动共享 bundle）。

## 5. 验证结果

1. **类型检查**：`npx tsc --noEmit -p tsconfig.json` -> `0` 错（exit 0）。
2. **单元测试**：`node --import tsx --test tests/agentx.test.ts` -> **4/4 通过**（URL 与键名清洗、种子 41 角色 360 剧本完整性、compileStories 立绘槽位/循环与收尾视频/简中回退、离线 `initializeData` 恢复与缓存命中 `resolveMedia` 与 `/api/status` 路由）。
3. **真实 Chrome CDP E2E**：`node --import tsx games/agentx/tools/e2e.mjs` -> **25/25 通过，0 未捕获页面 JS 异常**（独立 headless Chrome + SwiftShader，独立临时 dataRoot，端口 8823 / 9446，不触碰用户 9333 浏览器与共享壳）。已实测：
   - 目录 42 卡片及前 24 个角色头像批量解包渲染；
   - `4001` Spine 4.1 立绘加载、动作下拉 `1_idle -> 1_hurt` 切换；
   - 动态 CG 内联循环 WebM 播放（1440×806 非暂停）；
   - 静态 HCG 原生 `#image-dialog` 大图（1920×1080）；
   - 语音页 196 个按钮渲染及点击解包 m4a 播放（readyState=4，14.15s）；
   - 未解锁 H 剧情 `g-400101` 直接点开，HCG 差分背景与循环 WebM 步骤播放正常；
   - 主线 `g-20101` 双立绘（`4001`+`4005`）与哥特教堂背景舞台正确绘制；
   - 私密聊天 `c-300101` 内嵌 CG 气泡、结局奖励 CG 灯箱、分支选项交互推进；
   - `POST /api/collect`（202 -> 轮询至 `state='ready'`）闭环下载 `4028` 立绘与头像。
   - 截图目录（运行机 `%TEMP%/agentx-shots/`）：`01-catalog.png` ~ `10-chat-bubbles.png`，均已用视觉检查确认立绘边缘干净、双立绘站位与比例正确、字幕与立绘层级正确、头像与气泡内嵌图全部加载成功。

## 6. 已踩坑与经验（后续维护注意）
- `version.json` 的 XOR 周期是 **63** 而不是 zonenova 的 256；改动后必须确认 `JSON.parse` 能跑过第 128 字节等非零位置。
- `ax-asset-maps.json` 根字段为 `{ maps: {...} }`，读取必须经 `readAssetMaps()`（内含 mtime 缓存与大小写/规范化索引），不要直接读原始 JSON 顶层 `icon`。
- `charicon/0` 单包含 63 个头像，若对同 bundle 每个 key 单独并发跑 Python 会造成高 IO/CPU 争用；已在 `resolveImage` 内做 **per-bundle Promise 队列 + 最多 64 个同 bundle 兄弟键一次解包落盘**（带 `cache/img-batch` 临时目录与单键回退），首屏 24 个头像实测全部秒级 200。
- Spine 4.1.24 的 `.atlas` 使用紧凑键 `bounds/offsets/rotate`，必须使用 Spine **4.1** 系 `TextureAtlas` 解析（仓库根 `pixi-spine@4.0.6` 只支持 3.8/4.0，不能用）。`region.page.texture` 必须先经 `page.setTexture(SpineTexture.from(baseTex))` 注入，否则 `mesh.updateRegion()` 调 `region.page.texture.getImage()` 会报 null。
- 壳层 `fe()`（内联动态 CG）只会在 `section === 'presentation'` 且 `#inline-motion-stage` 在视口内时加载 `se`（`Player`），滚出视口或切换模型时会 `destroy()` 后 `new Player(...)`。因此自定义 `Player.destroy()` **必须把自己 append 的 DOM 节点全部移除**，不能只在容器里叠新的 `viewport`；否则 E2E `querySelector('video')` 会查到旧实例遗留的空 `<video>`。
- 壳层在 document/容器上有事件委托监听 `select` 的 `change`，自定义下拉 `change` 处理器需 `e.stopPropagation()`，否则切换动作会被壳层同步回默认动作。
