# Codenexia X（コードネクシアX）适配说明

游戏 ID：`codenexiax`（DMM GAMES / `codenexia_x_336368`）。非 LLM 聊天游戏，日系立绘 + ADV 文字剧情 + Spine 动态场景。

## 1. 鉴权、CDN 与加密结论（前期调查已验证）

- **资源下载无需鉴权**：版本接口 `VERSION_API_URL`（`api.codenexia-game.com/api/version/check?...uid=0...`）匿名可访问，返回资源版本号（默认种子版本 `2026-12-24-1075`）与 CDN 根。
- **CDN 不限制 IP、不加密 AssetBundle**：Bundle 存放在公开 AWS S3 `DEFAULT_CDN_ROOT`（`.../synchrocode/Bundle/Release/WebGL/`），直接 GET 即可 200，全量 bundle 未加密。
- **未解锁剧本可全量拉取**：剧本在公开 DataTables Bundle（`AVGStory.csv`）中，不需要账号解锁；本地 `csv`（`|` 分隔、`###` 前 5 行表头）+ `I2Languages.asset`（en/zh/ja/zh-TW）解析出全部日文剧本。
- **模型/语音为 Spine 4.2 与 AAC AudioClip**：站立绘与动态 CG Spine 为 4.2 格式（与宿主 spine-core 4.1/4.2 版本不兼容，查看器使用根目录 `@esotericsoftware/spine-core` 4.2.120 + `@esotericsoftware/spine-pixi-v7` 4.2.120）。Unity `AudioClip`（`CharacterVoice` `.ogg` 实际编码为 AAC）用 UnityPy `.samples` 导出 `.m4a`。

## 2. 数据规模（内置种子 `seed/catalog.json.gz`）

- **13 位角色**：10 名可玩角色（Id `1001`–`1010`）+ 3 名 NPC（`2001` 藤野七奈華、`2002`、`2003`，头像取 `Chapter_Head` 或 `icon:other`）。
- **77 篇未解锁剧情**（主线、好感、好感 R18、活动剧情），共 **4106 句**日文台词：
  - 1011 步为 Spine 剧情 CG（`avgcg:<id>`，其中绝大多数有 `CGAnimName` 阶段序列，无显式动作时播放器自动循环 `Loop_mid` 或首个 loop 动作）。
  - 立绘 3 槽站位（左/中/右，`figure:<FigureAssetId>`），CG 显示期间与立绘互斥；`CGResourceID` 为空表示**保持上一段 CG**，为 `'0'` 表示关闭。
  - 背景 `StoryBackgroundID`（`avgbg:<id>`，512×1024 竖屏背景，舞台上 `object-fit: cover`）。
  - 音频状态快照：BGM（`bgBGM`→`GameBgm` 等映射，音频包为 `.m4a`）与 `SoundID` 循环环境/喘息音轨（切句不重播，`0` 或空为停止），`Se` 单次音效切句播放；无台词的纯舞台行其 `Se`/`ShakeType` 折叠到下一行。
- **角色资源**：每角色 Spine 立绘（含 `Idle` / `ColseUp` 动作）、好感静态大图 CG（`FriendShipBigSprites/<CG>`，`bigcg:`）、好感 Spine 动态 CG（`avgcg:`），共 202 条角色语音。

## 3. 源码结构

- `src/config.ts`：CDN / 版本接口 / 代理（`CODENEXIAX_PROXY` 环境变量，默认 `http://127.0.0.1:11080` 且失败自动回退 `--noproxy '*'` 直连；`CODENEXIAX_PROXY=direct` 强制直连）、资源路径模板与下载分类。
- `src/manifest.ts` + `src/source.ts`：
  - 拉取并解析 YooAsset 版本文件与 `.bytes` 二进制清单（`manifest.bytes`）及 `assetBundle` 映射。
  - 大文件下载首选 `curl.exe` 写临时文件（避免 Node fetch 大文件中断），备用 CONNECT 隧道与宿主 `fetchResource`。
  - `resolveSpine` / `resolveImage` / `resolveAudio` 持久缓存到 `library/media/...`，带 `_done.json` 标记或已有非空文件直接复用。
- `src/tables.ts`、`src/stories.ts`、`src/catalog.ts`：
  - 解析游戏自定义 CSV 与 I2 多语言；按 `NextDialogID` 遍历链，结合 `FriendshipChapter` / `EventStoryConfig` 命名好感/活动链，并合并主线链（跳过 <5 句日文或 <80 字的中文/开发测试短桩）。
  - 角色归属支持 `participants` 与 `Friendship_(\d+)_` 标题 key 推断（修复 NPC 2001 归属 `'0'` 的孤儿链问题）。
- `src/collect.ts`、`src/media.ts`、`src/unity.ts`、`python/unity_export.py`：
  - 异步 `/api/collect`（锁文件 + 状态文件）与批量角色下载。
  - Python 常驻 worker（UnityPy）负责 Spine / 图片 / 音频导出；**图片优先匹配同名 `Sprite`（图集裁剪）再匹配 `Texture2D`**，修复早期把整张 SpriteAtlas 当成每个头像重复导出的问题。
  - 所有 Python 写文件均为临时文件 + `os.replace` **原子替换**（带 Windows 锁重试），批量头像导出跳过已存在文件，避免与浏览器并发读取产生 `ERR_CONTENT_LENGTH_MISMATCH`。
- `src/index.ts`：
  - `createService` 提供 `/api/status`、`/api/media-resolve?k=spine|image|image-h|audio&u=...`、懒二进制 `/api/media/(image|audio)/<token>`（双重 URI 解码，`sendLibraryBinary` 不显式传 `content-length` 由 Node 按实际 `Buffer` 计算，支持 Range 206）和 `/api/collect`。
  - `createDiscoveryService` 支持 `/api/discover` 刷新目录；`initializeData` 从种子还原 `library/index.json`、`metadata/catalog.json` 与 77 个 `library/stories/*.json`。
- `viewer/`：
  - `profile.ts` / `entry.ts`：实现壳 `CharacterVault` profile 契约（`scopes`、完整 `features`、`portraitStatus` 等）。
  - `player.ts` / `spine42.ts`：Spine 4.2 立绘与动态 CG 渲染（放大鉴赏、动作下拉框同步）。
  - `story-player.ts`：ADV 播放器（HTML 文本框 + 工具栏自动播放/静音/隐藏文本框/任意句跳转 + 壳 `StoryControls` 上一句/下一句/重播/全屏；`__cnxStory` 调试钩子）。
- `tests/codenexiax.test.ts`：5 个离线单元测试（剧本编译、CG/BGM/立绘状态快照与跨行继承、参数校验、错误编码不触网、种子在宿主 `initializeGameData` 契约下还原 77 篇）。
- `tools/e2e.mjs`：纯 Node CDP 端到端测试（默认端口 `8796` / CDP `9356`），13 项断言覆盖 collect 202、13 头像、立绘 Spine、动态 CG 内联切换与放大、静态大图弹窗、语音试听、ADV 立绘+背景+BGM、ADV Spine CG 与立绘互斥、SoundID 循环音轨、弹窗清理、无 anims Spine CG 跨句保持不重建、0 JS 异常 / 0 console.error。

## 4. 运行与验证

```bash
npm start
# 浏览器打开 http://127.0.0.1:8787/games/codenexiax/

# 重新构建本游戏查看器
node --import tsx -e "const { buildViewer } = require('./tools/build-viewer.ts'); console.log(buildViewer({ ids: ['codenexiax'], shell: false }))"

# 单元测试 / 全仓测试 / E2E
node --import tsx --test tests/codenexiax.test.ts
npm test
node games/codenexiax/tools/e2e.mjs
```

种子已内置在 `seed/catalog.json.gz` 与默认 `parsed-data/codenexiax/`（含 `project.json`），开箱即看 77 篇未解锁日文剧情；Spine/背景/静态 CG/音频首次查看时自动从匿名公开 CDN 下载解包并缓存到本地。
