# Taimanin RPGX（対魔忍RPGX）适配分析文档

## 1. 调研结论（能否适配 / 鉴权 / IP / 加密）

**结论：完全可适配，且可纯静态全量拉取未解锁剧本与全部必要资产，无需 DMM 登录、无需 Cookie、无需鉴权头。**

| 项目 | 结论 |
| --- | --- |
| 游戏引擎 | Unity WebGL（IL2CPP），Addressables 2.7 二进制 catalog（magic `0x0DE38942`） |
| 剧本是否需鉴权 | **不需要**。剧本以纯静态 AssetBundle 放在 CloudFront CDN 上，直接 HTTP GET 下载 `UnityFS`，不走游戏 API，不受账号剧本解锁进度限制 |
| 未解锁剧本全量拉取 | **可全量拉取**。非 R18 `Adv/Scenario/*.txt`（1,893 篇）在单个 bundle `WebGL/LIVE/Basic/adv_assets_all_<hash>.bundle`（约 14MB，1,893 个 TextAsset + 1,528 个 json）；R18 `Adv/Scenario_r18/*.txt`（2,071 篇）在单个 bundle `WebGL/LIVE/R18/r18_adv_assets_adv_scenario_r18_<hash>.bundle`（约 24.5MB）。当前目录共 **3,964 篇**（编译入库 **3,959 篇**，少数空脚本跳过） |
| CDN 是否限制 IP | **不限制**（国内直连 200，无 403/区域重定向）。CloudFront 域名：`https://dntgnyxcho2sk.cloudfront.net` |
| 资源是否加密 | **未加密**。catalog 无加密；`.bundle` 为标准明文 `UnityFS`（UnityPy 直接读取）；剧本 TextAsset 为 UTF-8 明文自定义 ADV 脚本；语音为裸 `.ogg` 直链（非 bundle） |
| 立绘 / CG / 背景 | 未加密。bundle 内是标准 `Texture2D` 图集 + `Sprite` 切片 + NGUI `UISprite` 预制体（Transform 父子层级 + SpriteRenderer / UISprite），UnityPy + 自写 Transform 合成器导出 PNG |
| 音频 | BGM / SE 在 Addressables bundle 中为 AudioClip（UnityPy 导出，Vorbis/MP3 样本经容器封装或原始样本字节），语音为直接下载 `.ogg` 裸文件 |

### 关键 CDN / 目录规律

- **主 catalog**（4 个文件，均直接 HTTP GET）：
  - `https://dntgnyxcho2sk.cloudfront.net/asset_bundles/WebGL/LIVE/catalog_rpgx.bin`（31.2MB）
  - `catalog_basicimage.bin`、`catalog_r18image.bin`、`catalog_table.bin`
- **Addressables key → bundle URL**：解析二进制 catalog 的 `m_Keys` / `m_Locations` / `m_BundleDependencies` / 字符串表得到 `{key: [bundleUrl, ...]}`，共约 19.25 万条 key。实现见 `python/unity_export.py` 内纯 Python `Catalog` 类（无外部依赖）。
- **语音裸文件规律**（抽样 50/50 返回 `OggS` 验证）：
  - tag 以 `_r18` 结尾（如 `chr_0001_1_0000_r18`）：
    `https://dntgnyxcho2sk.cloudfront.net/asset_bundles/DirectDownloadBundles/Adv/Voice_r18/<tag.rsplit('_',1)[0]>/<tag>.ogg`
  - 非 `_r18`（如 `c001_s01a_01`）：
    `.../DirectDownloadBundles/Adv/Voice/<tag.rsplit('_',1)[0]>/<tag>.ogg`
  - 全量唯一语音 tag 约 16.1 万个，因此**语音按需拉取 / 按需播放**，不在全量同步时预下载。
- **主数据表**：`WebGL/LIVE/Table/table_assets_all_<hash>.bundle` 内 12 个 MessagePack TextAsset（`tbl_GameUnit`、`tbl_String`、`tbl_GameItem` 等），用于提取角色名、CV、画师、简介、剧本数据库标题与差分配对 json。

## 2. 剧本格式与解析（`src/story.ts`）

剧本为 UTF-8 行文本，标签形如 `<TAG>arg1,arg2`，注释以 `//` 开头，`<GROUP>` / `</GROUP>` 为块标记，`<PAUSE>` 表示停页。

常见标签映射（编译为内部 step 元组，见 `src/steps-codec.ts`）：

| 标签 | 内部 step |
| --- | --- |
| `<NAME_PLATE>xxx` + 下一正文行 | `say`（说话人 = `xxx`，空白姓名 = 旁白） |
| `<VOICE_PLAY>tag` | 附加到随后 `say` 的 `voice` 字段 |
| `<ACTOR>slot,actorName,...` | `actor`（slot 0 中 / 1 左 / 2 右） |
| `<ACTOR_OUT>slot` | `out` |
| `<BG>name,...` | `bg`（name 为 `-`/`black` 等时特殊处理或清背景） |
| `<EV>name,...` | `ev`（显示事件 CG） |
| `<BGM_PLAY>` / `<BGM_STOP>` | `bgm`（值或 `''` 停止） |
| `<SE_PLAY>` / `<SE_STOP>` | `se` |
| `<UI_DISP>` / `<TRANSITION>` / `<EFFECT_FLASH>` / `<EFFECT_QUAKE>` 等 | `ui` / `fx` |

统计字段 `dialogueCount`（say 步数）、`voices`（去重语音 tag）、`actors`、`evs`、`bgs`、`bgms`、`ses` 存入 `library/index.json` 与 `metadata/catalog.json`。

### 角色列表（785 角色 + `main` 汇总目录项）

角色来自主数据表 `tbl_GameUnit` / `tbl_String`（提取正式名、CV、画师、简介、立绘基底 `uniBases`），并与剧本统计出的高频 `<ACTOR>` 立绘、`<EV>` CG、高频说话人交叉补全：

- 目录项 ID 采用 `ch<数字>`（如 `ch1` 秋山凜子），外加 `id: "main"` 的未归角色剧情合集目录项。
- 每角色 `titles` 存常用 `<ACTOR>` 立绘名（按在角色相关剧本中出现频次 + 数据表立绘名加权排序），前若干个为常见换装/服装差分。
- 角色名映射表 `nameToCharId` 将剧本 `<NAME_PLATE>` 的日文名（含全角括号别名去除后）映射到角色 ID，用于自动归集角色剧本与统计角色代表立绘。

## 3. Unity 资产解析与立绘合成（`python/unity_export.py`）

### `Catalog` 解析器

纯 Python 解析 Addressables 2.7 二进制 catalog：

- 文件头 magic `0x0DE38942`，偏移表定位 keys、locations、bundles、instance providers、scene providers 等块。
- 注意 Addressables 的字符串引用是 `dataOffset + stringIndex` 编码（key 的 `keyOffset` 指向 `{int32 offset, int32 type}` 结构，字符串块内以长度前缀存储）。
- locations 遍历其偏移表数组逐个解出 `internalId`、`providerIndex`、`dependencyKeyIndex`，再从 `m_BundleDependencies` 映射到最终 `WebGL/LIVE/...bundle` URL。

### `advMap` 资产定位（`build_adv_map`）

构建四张映射表供按需解析立绘 / CG / 背景 / 音频：

- `chrFolders` / `chrFoldersR18`：立绘前缀 → 文件夹 bundle URL。匹配规则：`<ACTOR>` 名（如 `rt_t003a_r18`）先精确、再逐步去尾缀做最长前缀匹配（如 `rn_t023c_r18` → folder `rn_t023`）。
- `evFolders` / `evFoldersR18` / `evExact`：`<EV>` CG 名 → CG bundle URL（99.99% 覆盖，12,681 个唯一 `<EV>` 值中 99.98% `<ACTOR>` 名能匹配立绘文件夹）。
- `bgs` / `bgms` / `images`：背景 / BGM / 通用 Sprite 的 bundle URL。
- `scenNormal` / `scenR18`：全量剧本 bundle URL。

### 立绘差分 `variants` 与 NGUI 渲染

R18 立绘 prefab 根节点下常挂 7~N 个并列子 GameObject 变体（如 `rn_t023a_r18` … `rn_t023g_r18`）：

- `BundleTree.variants()` 返回根节点直接子节点名列表（带 `_variants_memo` 记忆化），写入 `media-resolve` 返回 JSON 的 `variants` 数组。
- `render_variant(name, out)`：
  - 找到目标变体子树后合成其全部可见 Sprite（按 Transform 世界矩阵 + NGUI 尺寸/锚点摆放，应用 color/alpha）。
  - **局部表情差分**：若变体子树自身最大 Sprite 边长 < 250px（说明只有脸/表情小贴片），自动向上叠加根节点的基础身体 Sprite，得到完整立绘。
  - 非目标变体的兄弟节点不渲染（变体 GameObject 在 prefab 里可能 `m_IsActive=1` 同时存在，必须按选中变体隔离）。

### Python 调用方式（`src/unity.ts`）

- `pythonPath()` 优先使用项目虚拟环境 `.tools/python/taimanin_rpgx`（由 `npm run setup:python -- taimanin_rpgx` 创建，依赖见 `requirements.txt`：`UnityPy==1.25.4`、`msgpack`、`Pillow`），其次 `TAIMANIN_PYTHON` / `VAULT_PYTHON` / 全局 Python。
- 常驻 worker 池：`spawn(pythonPath(), ['-X', 'utf8', 'unity_export.py', 'serve'])`，JSON Lines 协议，`{id, command: 'media', ...}` → `{id, ok, result}`；`TreeCache(6)` 缓存最近 6 个 `BundleTree`。
- 一次性调用（全量 catalog 构建）：`runPythonOnce({command:'catalog', ...})`。
- bundle 下载缓存：`root/cache/unity-bundles/<sha256(url)>.bundle`，校验 `UnityFS` 魔数。

## 4. 服务接口与资源解析（`src/index.ts` / `src/source.ts`）

适配器挂载于 `/games/taimanin_rpgx/`：

- `GET /api/extract`：若 `library/index.json` 尚未就绪，从打包 seed `seed/catalog.json.gz` 恢复（`initializeGameData`）后返回 `{ready:true}` 等；由宿主 `app/initialize.ts` 负责首次 seed 落盘。
- `POST /api/collect`：批量收集某角色立绘 / CG / 语音元数据（`scope` 校验，拒绝 `main` 批量收集以免误拉 16 万语音；语音 tag 直接拼裸 URL 无需下 bundle）。
- `GET /api/media-resolve?k=<kind>&u=<name>[&v=<variant>][&p=<pos>]`：
  - `kind` 白名单：`actor` / `ev` / `bg` / `bgm` / `se` / `voice` / `sprite` / `icon` 等（未知 `k` 返回 400）。
  - 解析结果为本地已导出文件（`library/media/...`）或远端语音直链 URL，返回 `{file, width, height, variants, ...}`，前端播放器拼接为 `/games/taimanin_rpgx/library/...` 访问。

## 5. 前端播放器与角色页（`viewer/`）

构建：`node --import tsx tools/build-viewer.ts`（或 `{ shell: true, ids: ['taimanin_rpgx'] }`）产出 `dist/module.js`。

### `viewer/story-player.ts`（全屏剧本播放器）

- 数据从 `library/stories/<id>.json` 懒加载（`steps` 元组用 `src/steps-codec.ts` 的 `decodeSteps` 还原；该模块不依赖 Node 内置模块，保证浏览器 esbuild bundle 干净）。
- 舞台渲染：背景图（`<img class="tm-bg">`）、事件 CG（`<img class="tm-ev">`，显示时隐藏立绘）、立绘层（`.tm-actors`，支持中/左/右三槽位，按 `pos` 定位）、底部对话框（说话人 `.tm-speaker` + 正文 `.tm-text`）。
- 音频：3 个 `<audio>` 元素挂在隐藏容器 `.tm-audio-sink`（`data-kind="voice|bgm|se"`）中并 append 到 `host` 内（保证弹窗 DOM 作用域查询与浏览器音频策略可及）。
  - 语音：进入带 `voice` 的 `say` 自动解析并 `play()`（切句时切换 src，遇到无语音旁白行暂停上一句语音）；点画面 / 「下一句」推进。
  - BGM：`<BGM_PLAY>` 后循环播放直至 `<BGM_STOP>` 或退出；SE 触发单播。
  - 支持「语音：开/关」「BGM：开/关」「从头播放」与上次阅读位置记忆（`localStorage`）。

### `viewer/character-view.ts`（角色详情页）

- **立绘 + 换装差分栏**：立绘下方注入 `#taimanin-variants` 差分按钮组。`enhanceRole` 首次打开角色时自动 `media-resolve` 首个 `portraitActors` 取得 `variants` 列表渲染按钮（无需先点立绘），点击按钮调用 `showActor(actor, variant)` 切换并叠加显示标签。已支持从 CG / 立绘 URL 打开大图。
- **CG 列表**：展示该角色关联剧本与立绘名推导出的 `<EV>` CG 缩略图，点击弹窗看大图。
- **语音试听**：在 `#role-voices` 上以捕获阶段 `stopImmediatePropagation` 拦截宿主 `.voice-choice` 点击，设置隐藏 `<audio id="role-voice-player" preload="auto">` 播放对应裸 `.ogg`（保留宿主原生播放器 UI 与进度条）。
- **角色资料**：`viewer/profile.ts` 展示 CV、画师、简介与基本标签。

### 样式与入口

- `viewer/styles.css`：立绘层、EV 层、对话框、差分栏与 CG 网格样式。
- `viewer/entry.ts`：导出 `mountCharacterView` / `mountStoryPlayer` 等挂载函数，供宿主 `module.js` 调用。

## 6. 种子包与冷启动

- 仓库内打包 `seed/catalog.json.gz`（约 **29.9MB** gzip，解压约 **111.8MB** JSON < 宿主 `gunzipSync` 的 **128MiB** 上限），内含全部 3,959 篇编译后剧本步骤、索引与 `metadata/catalog.json`。
- 新环境首次启动时 `initializeGameData` 在 ~3.5 秒内将 seed 落盘到数据根目录（3,959 个 story JSON + `library/index.json` + `metadata/catalog.json` + `metadata/seed-state.json` 标记），二次启动 < 5ms。
- 图片与语音不在 seed 内（立绘/CG 按需解析 Unity bundle 并本地缓存 PNG，语音直接流式播放 CDN `.ogg`），因此冷启动零大流量下载也能立即浏览全部角色与全部剧本文字。

## 7. 踩坑与修复记录（重要）

1. **立绘缓存分支丢 `variants`**：`do_media` 中若输出 PNG 已存在会直接返回 `{out, width, height, cached: true}`，导致老缓存 PNG 对应接口 `variants` 永远为空。修复：缓存命中时若 `op == 'actor'` 仍从 `TREE_CACHE` 取 `variants()` 一并返回（并已对 `variants()` 记忆化）。
2. **首行注释是标签导致标题乱码**：`kar_*` 等 321 篇剧本首行是 `//<BG>black,NONE`、第二行才是 `//　标题`，原解析把 `<BG>black,NONE` 当标题。修复：`commentTitle` 收集时跳过 `body.startsWith('<')` 的注释行。
3. **播放器音频元素未挂 DOM**：`new Audio()` 未插入 `document`，部分浏览器策略/调试器行为异常；现统一挂进弹窗 `host` 内的 `.tm-audio-sink`。
4. **无用户手势时 Chrome 拒播音频**：E2E 测试必须用 CDP `Input.dispatchMouseEvent` 真实点击触发 `play()`，否则 autoplay policy 会让 `audio.paused` 一直为 `true`（真实用户点击不受影响）。
5. **旁白行语音不变是正常现象**：大量旁白句本身没有 `<VOICE_PLAY>`（`voice === ''`），现在切到无语音旁白时会自动 `voiceAudio.pause()`，带语音行则正确切换对应 ogg。
6. **一次性 Node 脚本退出**：`unity.ts` 的常驻 Python worker 不会自动退出，离线批处理脚本末尾需显式 `process.exit(0)` 或 kill worker，否则进程挂起。
7. **自定义目录视图必须实现 `destroy()`**：宿主 shell 在切换游戏时直接调用 `gameView?.destroy()`（可选链只作用于 `gameView` 本身，不作用于方法）。`TaimaninCatalogView` 原本漏写 `destroy()` 导致切换游戏时报 `B?.destroy is not a function`。已补齐 `destroy()`（断开 IntersectionObserver、移除事件监听、清理 `#taimanin-variants` 与滚动哨兵节点），并改用实例级 `boundElements` 集合管理 `portrait-forms` / `role-media` / `role-voices` 的绑定，保证切走再切回后能干净重新绑定而不残留旧实例闭包。
8. **seed 的 `file` 字段与 `mergeSeedStories`**：重新运行 `syncCatalog` 重写 `library/index.json` 时，之前单独 collect 写入条目的 `file` 字段可能被重置（不影响使用：`media-resolve` 按需重新解析，毫秒级返回；`metadata/collect-state.json` 的 collected 标记独立保存）。如需重置为纯 seed 状态，删除 `parsed-data/taimanin_rpgx` 下的 `library/` 与 `metadata/` 后重启服务即可从 seed 全新恢复。

## 8. 测试与验证结果

- 单元测试 `tests/taimanin_rpgx.test.ts`（7 项全部通过）：
  - 剧本解析、steps 编解码往返、ID/scope/voice URL/文件夹匹配校验。
  - `//<BG>` 标题注释修复回归测试。
  - 真实 `seed/catalog.json.gz` 全新目录 `initializeGameData` 恢复测试。
  - `buildLibrary` / `buildSeedFiles` 文件命名模式校验、服务路由参数校验。
- `npx tsc --noEmit` 类型检查通过。
- 真实 Chrome（CDP 9333）端到端验证通过（0 console error / 0 uncaught exception）：
  - 目录页卡片与立绘缩略图正常加载。
  - `ch1`（秋山凜子）立绘加载成功，差分栏显示 7 个按钮，真实点击切换差分图片与标签成功。
  - 语音试听真实点击后播放（`readyState=4`，时长 7.5s，`paused=false`）。
  - 回想剧本 `【神眼逸刀流】秋山凜子08` 连续真实点击「下一句」推进 110 步：
    - 解析并切换 **46 个不同语音文件**，43 次采样确认语音正在播放（`currentTime` 推进）。
    - **BGM** 在 108/110 次采样中持续播放。
    - 立绘前半段正常显示（58 次采样），`<EV>` 出现后正确切换为事件 CG（38 次采样显示）。
