# Tenkei Paradox（天啟悖論 / 天启悖论）CLH 适配说明

来源项目：`F:\wip\tenkeiprdx-collector`（浏览器扩展采集器，作者 Connect-a）。原游戏服务器已关服，CLH 适配目标是**离线内置剧情 + 按需从仍存活的 CDN 导出美术/立绘/语音 + 导入 collector 导出的剧本文件**。

## 1. 关服后 CDN 存活状态（2026-12-25 实测）

- **Addressables 资源 CDN 仍存活且国内直连可用**：
  - 根：`https://cdne-paripari-prod.tenkei-paradox.com/production/production0-864dc0b0-6f1a-4aaa-bb36-703600ea7966`
  - Bundle URL：`${CDN_BASE}/Assets/WebGL/${rel}`（`rel` 来自 9 个 `*_catalog.json` 解析出的 `assets/...bundle` / `spines_assets_spines/...bundle` / `stills_assets_stills/...bundle` 等路径，**无需 SAS 签名**）。
  - 立绘（Spine 3.8，`p-...` skeleton）、动态 CG（`kind:'cg'`）、静态 CG / 背景 / 道具图标、角色语音包、剧情语音 bundle（`adventurevoice/...`）均在 `media-resolve` 首次访问时自动下载 + UnityPy 解包导出并本地缓存，不预拉全量。
- **Master 数据 URL（带 Azure SAS，见 `src/config.ts`）仍有效**：
  - 在线 master `MASTER_LIVE_URL`：SAS 有效至 `2027-08-17`（提供角色、技能、主线/活动目录、CV 映射等行数据，但 `tag 32` 行内嵌剧本 `p[16]` 为空）。
  - 离线 master `MASTER_OFFLINE_URL`：SAS 有效至 `2027-12-03`，`tag 32` 行的 `p[16]` **内嵌了 1,103 段完整离线剧本**（cmd 数组），已预编译进种子。
- **在线活动/角色剧本（`production/scenes/<id>.bin`）**：存放在私有 Azure Blob，原本只能靠持有对应角色的游戏账号在游玩时通过 API `getDetails` 获取 SAS 下载。关服（2026-08-26）后游戏 API（`https://app-paripari-prod.tenkei-paradox.com/api/Environment/EnvConfiguration`）虽仍监听但返回 `200` 空体，无法再签发新 SAS（关服前已签发的 SAS 有效期至 `2027-08-17`，至今可用）。无 SAS 或容器直链返回 404，也不存在于任何公开 Addressables bundle / statics 目录内。
- **社区公开分享剧本存档（已并入内置）**：来自 live2dhub T6058 帖内玩家公开 Google Drive 分享（关服前自抓 `.bin`）：
  - `feital`（#23，`天啓.rar`）：https://drive.google.com/file/d/1whabpTKsJj6M8jlp884b6uKVPVyTAwnt/view （3,011 个场景包）
  - `moeyuitex`（#26，`天啓Drama.zip`）：https://drive.google.com/file/d/10Xes_tXhPdJ3RGVcTdFJ9V54OGErcO1s/view （874 个场景包，去重后 460 个新增）
  - 两存档去重得 3,471 个场景，与官方离线 1,103 个场景并集 **3,473 个场景**。用 `tools/pack-extra-scenes.ts` 打包为紧凑场景压缩包 `tools/extra-scenes.json.gz`（~7.6 MiB，随仓库分发，种子构建无需再访问网盘）。
- **剩余约 1,254 篇（1,211 角色 + 38 活动 + 5 特别）公开渠道无 `.bin` 留存**，无法自动获取；仍保留本地 `.bin` 导入通道。

## 2. 开箱内置内容

`seed/catalog.json.gz`（gz 约 9.2 MiB，解压后约 45.4 MiB，含 `library/index.json`、`metadata/catalog.json`、`metadata/offline-scenes.json`（官方 1,103 场景）、`metadata/builtin-scenes.json`（增量 2,370 个公开存档紧凑场景，新文件名保证老项目也能按种子 `'wx'` 规则自动写入））：

- 465 个目录条目：463 名角色（含立绘 Spine、表情/Skin、动态 CG、静态 CG、角色语音文本）+ 聚合卡 `main`（主线与支线剧情）+ 聚合卡 `events`（活动剧情合集）。
- 4,217 篇剧情目录（`skeletons` 立绘/动态 CG 索引、`voiceAdventure` 4,632 条剧情语音 bundle 映射、`voiceCharacter` 479 个角色语音包映射）。
- **2,963 篇剧情直接内置文本、点击秒开、无需导入**：主线 **1,091/1,091（100%）**、活动剧情 **944/982**、角色剧情 **891/2,102**（覆盖 305 名角色的个人剧情，其中大量角色全 5 篇完整内置）、特别剧情 **37/42**。约 9.2 万句配音全部有对应语音 bundle 映射。
- 种子不存 155 MB 的预编译 `library/stories/*.json`（避免超种子 128 MiB 解压预算）；宿主 `app/server.ts` 在 `gameProject()` 初始化种子后调用模块声明的 `adapter.initializeData?.(root)`（已在 `src/index.ts` 实现按进程缓存的幂等编译，`stories.ts` 用 `metadata/story-sync.json` 戳记避免重复编译），首次请求约 2 秒内自动把全部 2,963 个剧情 JSON 编译写入 `library/stories/` 并更新 `library/index.json`（playable/tags=`内置`）。
- 角色卡显示 `剧情 内置数/全篇数`；仅有未内置篇目的角色在剧情列表顶部显示简短说明；极少数未内置篇目标记为 `· 未内置`，导入弹窗明确解释关服后无法自动拉取的原因及本地 `.bin` 导入方式。

## 3. 导入 collector 抓取的剧本（`src/import-scenes.ts`）

支持三种方式：

1. **目录页工具栏「📥 导入已抓剧本」按钮**：弹窗里可直接选择/拖放文件上传（浏览器分批 base64 POST `/api/import-scenes`，`app/server.ts` 对该路由的 JSON body 上限放宽至 64 MiB，并在后台子进程执行），也可填服务器上的目录/文件完整路径。
2. **剧情播放器「已抓剧本」导入弹窗**：未解锁剧情按钮会直接定位提示 `binIds`。
3. **默认投放目录**：把文件放进 `parsed-data/tenkeiprdx/import-scenes/`（首次生成 `README.txt`），在弹窗里点扫描默认目录即可。

支持的文件格式：

- `scene_<id>.bin` / 原始 `getDetails.bin`（MessagePack + LZ4 压缩，优先解析，保留完整站位、表情、皮肤、插入图等指令）。同目录同名 `.bin` 与 `.json` 同时存在时优先 `.bin`。
- collector 导出的 `scene_<id>.json`（`{sceneId, count, lines, castIds}` 时间线 JSON）：自动转换为紧凑场景元组导入；因 collector 自身在该 JSON 中省略了每个 cast 的 `pos/expr`，只有 JSON 时角色站位按人数均匀分布。
- 含 `production/scenes/<id>.bin?SAS...` 链接的文件（`getDetails*.bin`、`.har`、`.txt`、`.log`）：提取 SAS URL 直接尝试下载并解码（若 SAS 未过期）。

导入后写入 `parsed-data/tenkeiprdx/metadata/imported-scenes/<sid>.json`，并运行 `ensureStoryFiles` 增量编译/合并到 `library/index.json` 与 `library/stories/*.json`，前端原地刷新 `library` 并重新渲染。

## 4. 代码结构与维护命令

- `src/msgpack-lz4.ts`：Master / Scene `.bin` 解码（LZ4 块 + MessagePack），`encodeSceneBin`/`decodeSceneBin` 供测试往返。
- `src/catalog.ts`、`src/catalog-sync.ts`：Addressables JSON catalog 解析（含字符串/偏移内部表格式）、master 行映射、立绘/动态 CG/语音索引构建、`discover` 目录同步。
- `src/scene-codec.ts`：场景指令（33 字段数组）↔ 紧凑元组互转、编译为剧情播放器 `frames`（`speaker/text/voice/bg/still/cast/bg/insert/bgm/se/effects`）。
- `src/source.ts`（`MediaSource`）：`resolveRequest` 参数 `k=spine|image|voice|cvoice|bgm|se`；调 `python/unity_export.py`（UnityPy）把 bundle 里的 `TextAsset`（`.skel` + `.atlas`）、`Texture2D`（导出 PNG 并把 atlas 页面名改为实际文件名、按 `size` 比例缩放 UV 坐标）导出。
- `viewer/`：`profile.ts`（宿主契约）、`player.ts`（基于 `pixi-spine` 的 Spine 3.8 渲染器，支持表情与 Skin 下拉）、`story-player.ts`（单 PIXI WebGL canvas 多角色 ADV 播放器 + `<audio>` 语音/BGM/SE + 回想/跳转/自动/隐藏界面）、`character-view.ts`（目录卡/语音/CG 懒加载回填/表情栏/导入弹窗）。
- 重建种子：`node --import tsx games/tenkeiprdx/tools/build-seed.ts`（加 `--force` 强制重下 master/catalog 缓存；缓存位于系统临时目录 `tenkeiprdx-seed-cache/`）。重建后首次启动宿主会自动解包 seed 中缺失文件，不会覆盖已有用户数据，并合并剧情条目。
- 只构建本游戏前端 bundle：
  `node --import tsx -e "import('./tools/build-viewer.ts').then(m => m.buildViewer({ ids: ['tenkeiprdx'], shell: false }))"`
- 测试：`node --import tsx --test tests/tenkeiprdx.test.ts`，全仓 `npm test`。
