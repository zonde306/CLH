# Alliance Sages R（アライアンスセージス）适配说明

## 1. 游戏与 CDN 基本情况

- 游戏地址：`https://play.games.dmm.co.jp/game/alliancesagesr`（FANZA GAMES / DMM GAMES 浏览器版，Unity WebGL）。
- 外层 gadget（`osapi.dmm.com/gadgets/ifr`）定义：
  - `gameDomainUrl` / CDN 根：`https://dgpy66k08gpp0.cloudfront.net`
  - 页面路径前缀：`/c_fanza_ob3`（如 `/c_fanza_ob3/index.html`）
  - 鉴权接口：`https://job.alliancesages.com:443/oauthapi`（仅游戏内登录会话用）
- **下载必要资产是否需要鉴权**：**不需要**。剧本、主数据表、Bundle 清单、全部立绘/背景/CG/Spine/语音/BGM 都可以不带 Cookie、不带 OAuth token 直接从 CloudFront 公开下载。
- **CDN 是否限制 IP**：不限制日本 IP；直连 CloudFront 正常。游戏自有 API（`alliancesages.com`）有 DMM 账号鉴权，但本适配器**完全不调用游戏私有 API**（不读用户背包/进度），因此也不存在账号封禁风险。
- **未解锁剧情能否拉取**：**可以全量拉取**。全部剧本（含未解锁主线 `Map/90000.json`、角色好感支线、活动关卡 `Map/event_*.json`、个人回想 `CharEvent.json` 里的 `eventName` 等）都打包在公开 `event_ja` UnityFS Bundle 的 TextAsset 中，不在服务端按进度下发。

## 2. 资源加密与解密难度（极低，已完整还原）

1. **版本与 Bundle 列表**
   - 当前版本号：`GET https://dgpy66k08gpp0.cloudfront.net/data_ob/update/webgl/version.txt`（纯文本版本号，如 `2.0.x`）。
   - 资源清单：`.../data_ob/update/webgl/<version>/Global` 或清单对象（见 `source.ts getFileList()`），URL 为 `.../data_ob/update/webgl/<version>/<bundleName>`，Bundle 名称本身作为路径文件名直接使用（不是 hash 名）。

2. **`clientData.zip` 静态主数据表**
   - URL：`https://dgpy66k08gpp0.cloudfront.net/data_ob/table/clientData.zip`（未加密 zip，约 52 个 `.json` 表文件）。
   - 表内字段加密：`Base64( AES-256-CBC( JSON [, gzip/zlib压缩] ) )`。
   - 密钥与 IV 硬编码在 WebGL wasm 常量池中（公开静态值，不随用户/时间变化）：
     - Key（ASCII 32 字节）：`59076247955067694624341737726362`
     - IV（ASCII 16 字节）：`6873179246473134`
   - 解密后若为 `1f 8b` 再 gunzip、`78` 头尝试 inflate，得到 UTF-8 JSON。实现见 `src/crypto.ts` 与 `python/unity_export.py` 的 `extract_client_zip`。
   - 难度：**纯静态 AES，拿到常量即全解，无密钥协商、无服务端签名**。

3. **剧本 Bundle（`event_ja` 系列）**
   - 位于 `fileList` 中名为 `event_ja`（或路径后缀 `/event_ja`）的 UnityFS Bundle 中（主包 + 日期增量包），**Bundle 本身不加密**。
   - 内部 TextAsset 存剧本指令文本/结构，UnityPy 直接读取（`python/unity_export.py` `extract_scripts`）。共抽取 **4851** 个剧本，目录引用 **100% 覆盖**。
   - 全量 `event_ja` 解压文本仅 ~10MB 级，随编译期一次性抽取编译进种子，无需运行时联网拉剧本。

4. **图片 / Spine / 语音 / BGM Bundle**
   - 标准 UnityFS，**无资源加密**，直接 UnityPy 解包：
     - 立绘 PNG：`cardimage0..7`（Texture2D，fmt 12 RGBA32 / fmt 4 RGB24 → `.image` 存 PNG）。图标来自 `atlasName` 指向的图集内 Sprite（`iconName`，如 `1001`），未解出图集 Sprite 时回退 `tachieBundle/tachieAsset`。
     - Spine 3.8（JSON + `.atlas` + Texture2D 页）：
       - 角色立绘：`spinecharXX`（`Card.tachieSpineBundle`/`tachieSpineAsset` 或 `btSpineBundle`），动作通常 `idle` 等。
       - 皮肤立绘：`skinimage*` 等。
       - 剧情动态 H CG（`spine_on` 引用）：来自 `hscene`~`hscene25` 等动态 Spine Bundle（`b` 字段为 bundle/asset 形式或经映射解析）。
       - 背景（部分静态 CG 也走 `bg`）：`bg` Bundle 的 Texture2D。
     - 语音：`cv_<charId>` 每角色一个 Bundle，AAC 压缩 AudioClip，UnityPy `a.samples` 直接导出 `.m4a`，浏览器 `<audio>` 原生播放，无需 ffmpeg。
     - BGM：`bgm` Bundle，同为 AAC AudioClip 导出 `.m4a`，循环播放。

## 3. 关键表结构与目录映射

- `CharInfo.json`（342 角色）：`id`、日文名/CV/简介等。
- `Card.json`（705 卡）：`charId`（或角色关联字段）、`tachieBundle`/`tachieAsset`（PNG 立绘）、`tachieSpineBundle`/`tachieSpineAsset`（Spine 立绘）、`btSpineBundle`、`cv`（语音 bundle 如 `cv_1052`）、`atlasName`/`iconName`（头像图标）、`previewEvent_eventName` 等。
- `CharEvent.json`（2136 行）：`eventName` 个人剧情脚本名（约 1172 条含日文 `title.ja` 与 `kizuna` 好感度）、`type:1` 条目对应 `Map/branch.json` 战斗前后剧情。
- `Map/90000.json`（主线）、`Map/branch.json`（角色支线）、`Map/event_2021.json`~`event_2026.json` 与 `Map/98000.json` 等（活动关卡 `story`/`endStory`/`isPureStory`）。
- `CharLines.json`（触摸/语音台词，`voice` 如 `voice-02`）+ `LanguageClient.json`（UI 文案）。

### 目录规模（种子 `seed/catalog.json.gz`）
- 角色条目 **344**（342 角色 + 按 Card 补全/去重项 + `main`「全剧情与回想」总览入口；卡片数 345 含汇总）。
- 故事条目 **4630**：个人回想、主线 `Map/90000`、支线 `branch.json`（战前/战后分段拼接并标注）、活动剧情、好感小剧场（含分支选项 `opts`）等。
- 角色资产分类（`viewer/profile.ts scopes`）：
  - `all` 全部资源 / `portraits` 立绘（Spine 立绘模型 + PNG 立绘）/ `motions` 动态 CG（Spine）/ `cg` CG（图片）/ `stories` 剧情背景与 BGM / `voices` 语音。
- 立绘与动态模型注册在 `index.skeletons`（`kind: 'portrait'` 或 `'spine'`，`bundle`/`asset`），前端按需请求 `/api/media-resolve?k=spine...` 解出 Spine JSON、atlas、贴图 PNG 后由 `@pixi-spine/runtime-3.8` 渲染（版本恰为 Spine 3.8，与仓库 `pixi-spine@4.0.6` 兼容）。

## 4. 代码结构与工作流程

- `game.json`：`{ id: 'alliancesages', name: 'アライアンスセージス R', ... }`
- `src/index.ts`：GameModule 入口（`prepareLibrary`、`resolveMedia`、`collect`、`catalog` 等接口对接宿主）。
- `src/crypto.ts`：AES-256-CBC + gzip/zlib 表解密。
- `src/source.ts`：CDN 版本、Bundle 列表缓存（12h）、Bundle 下载（并发合并、原子写缓存）、`clientData.zip` 拉取与解密抽取、图标批量导出。
- `src/story.ts`：剧本指令数组编译为播放器 `CompiledLine`（说话人 `n`/`face`/`skin`/`sa`、背景 `bg`、BGM `bgm`、语音 `v`（裸 clip 名回退该角色 `Card.cv` bundle）、`clear`/`impact`/`flash`/`spine_on`/`spine_off`/`spine_anim`/`spine_skin`/`sub_title` 等命令、跳转 `to`/`tag`、分支 `opts`）。
- `src/catalog.ts`：聚合表与剧本生成 344 角色条目、4630 剧情 JSON、Spine skeletons 索引，并写 `parsed-data/alliancesages/library/` 与 `index.json`。
- `src/collect.ts`：按角色与 scope 下载并缓存立绘/CG/动态 CG/语音/剧情背景与 BGM，写入 `library/media/...` 并把 `index.json` 中对应项标 `downloaded: true`（`collect('1001', 'all')` 实测 21 项全成功）。
- `src/unity.ts` + `python/unity_export.py`：常驻 UnityPy worker 池（支持 `pool` 并发与 `runPythonOnce` 一次性任务，worker 已 `unref` 并 `closeUnityWorkers()` 清理，不阻碍 node 退出）。操作包括：
  - `extract_client_zip`（解密所有 JSON 表与 `Map/*.json`）
  - `extract_scripts`（从 `event_ja` bundles 提取剧本）
  - Spine 三件套导出（JSON TextAsset + `.atlas` TextAsset + 所有引用页 Texture2D PNG，含多页 atlas）
  - 图片/图标导出、AudioClip `.m4a` 批量导出
- `viewer/`：
  - `entry.ts`、`profile.ts`（壳层接入、`Player` 兼容接口、6 种 scope、路由/收藏、`storyEngine`）
  - `spine-player.ts` + `media.ts`（`SpineCanvas`）：基于 PIXI 7 + `@pixi-spine/runtime-3.8` 的立绘/动态 CG 舞台。动态 CG（`kind !== 'portrait'` 及剧情 `spine_on`）使用 `cover` 铺满模式（按当前动画稳定帧采样可见 Mesh/Region 顶点 AABB，scale 取 `max(w/bw, h/bh)` 并居中裁剪溢出部分，消除黑边/letterbox）；立绘保持 `contain` 不裁头。
  - `character-view.ts`：角色详情扩展（动态 CG 预览、CG 画廊按需解析、语音试听）
  - `story-player.ts`：剧情播放器（文本/说话人、背景切换、立绘多角色 `slot` 与皮肤/表情切换、`spine_on` 动态 CG 挂载与动画/皮肤指令、语音与 BGM 独立 `<audio>` 播放与音量开关、台词回溯、自动播放/跳过演出、分支选项跳转、localStorage 位置记忆）
  - `media.ts`：按需请求 `media-resolve` 并缓存 promise、解析 Spine 纹理 URL 为 data/blob URL 供 `@pixi-spine` 加载。
  - `styles.css`、`dist/module.js`（633KB）。

## 5. 构建、种子与测试

```bash
# 安装依赖（UnityPy / Pillow）
python -m pip install -r games/alliancesages/requirements.txt

# 重新编译种子（联网从 CDN 拉最新版本 clientData.zip 与 event_ja）
node --import tsx games/alliancesages/tools/build-seed.ts

# 构建本游戏 viewer 模块（不改共享壳）
node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; buildViewer({ ids: ['alliancesages'], shell: false });"

# 类型检查与单元测试
npx tsc --noEmit
npm test   # tests/alliancesages.test.ts 5 项 + 全库回归 73/73
```

### 已验证清单（真实 Chrome CDP + 隔离 dataRoot）
- 目录 345 卡渲染、图标按需本地解出 PNG 200。
- Spine 立绘渲染、PNG 立绘页签切换、动态 CG 页签动作切换渲染 Spine。
- 角色语音试听 m4a 播放；CG 缩略图与 `#image-dialog` 大图展示。
- 剧情播放器：台词/说话人、CDN 背景图、`spine_on` 动态 CG Spine canvas、剧情语音 m4a 播放、BGM（`waltz.m4a`）AAC 解码播放、分支选项显示与跳转、未解锁主线直接播放。
- 角色 `collect`（`voices` 与 `all` scope）异步任务 `state:'ready'`、`saved` 全部成功且本地文件落盘，`downloaded` 标志正确更新。
