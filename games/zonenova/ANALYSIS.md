# ZoneNova（ゾーンノヴァ / DMM `ZoneNova_268973`）适配技术文档

> 状态：已适配（`adapter: 'zonenova'`）。资源与剧本**完全匿名公开、无需 DMM 登录态或 token、无需业务服鉴权，CDN 不限 IP，包含全部未解锁 H 剧情与动态互动 CG**。

## 1. 技术栈与来源

- 厂商：KLEO INTERNATIONAL(SAMOA) INC.（DMM `AppId 792246`）。
- 客户端：Unity 2022.3 WebGL + IL2CPP + IFix，Spine **4.1.24**，MasterMemory / MessagePack-CSharp（LZ4），互动 CG 使用自定义 MonoBehaviour（`IteractiveCG_Setting_*`）。
- 业务服（仅玩家存档/抽卡/在线玩法，适配完全不需要）：`https://zonenova.future-step.net:20002`（MagicOnion / gRPC）。
- 配置接口（匿名可选）：`https://zonenova.future-step.net:12000/ServerConfig/GetConfig?appVersion=1.06&customAppIdentifier=DMM_WEBGL_RELEASE`，返回 `AssetBundlePath`、`MasterDataDownloadPath`、`MasterDataVersion` 等。

## 2. CDN 与资源 URL 规则

基址：`https://d23odp11837l0m.cloudfront.net/amgameassetDMM/Prod/`（可用环境变量 `ZONENOVA_CDN_BASE` 覆盖）。

- **匿名性 / IP**：CloudFront 直接 GET 全部匿名 HTTP 200，无 Referer / Cookie / Token 校验，美区 / 日区 / 大陆出口均无 IP 白名单限制。大陆直连速度较慢且偶发断流，故默认代理使用 `process.env.ZONENOVA_PROXY || HTTPS_PROXY || ALL_PROXY || 'socks5://127.0.0.1:1080'`（直连也可覆盖为空字符串）。
- **AssetBundle URL**：逻辑名 `logicalName`（如 `portrait/3001`、`prefab/characterspine/cg/1/4001`、`avgres/vo/4001`、`version.json`）对应：
  ```
  <CDN>/AssetBundles/WebGL/<MD5('WebGL' + logicalName) 大写 HEX>.ab
  ```
  例如 `version.json` → `1D330B2007429978055B6EF9BBB58A15.ab`（1,410 个逻辑 bundle 的总清单），`avgmasterdata` → `B357194EF3500732AEDB57C3714BF26C.ab`。
- **`version.json` bundle**：内嵌 TextAsset 逐字节异或 `byte ^ (i % 63)` 得 JSON `{version, assetBundleMetadatas: {logicalName: {hash, fileSizeInMB, dependencies, rawChecksum}}}`。注意 `hash` 字段**不是** URL 文件名（URL 只用上面的 MD5 公式）。
- **`.ab` 外层封装与解包**：文件头为自定义 `UtS\0` 填充包装（约 1141~1768B），其后紧跟标准 `UnityFS`。Python `games/zonenova/python/unity_export.py` 定位 `raw.index(b'UnityFS')` 后用 UnityPy 加载，并固定 `UnityPy.config.FALLBACK_UNITY_VERSION = '2022.3.0f1'`。纹理/AudioClip（AAC `m_CompressionFormat=7`，UnityPy `.samples` 直接导出 `.m4a`，浏览器原生可播）**均无加密**。
  - 注意：`.skel` 二进制必须按 `m_Script` 原始字节从 `o.get_raw_data()` 精确切片，**不要**用 `ord(ch) & 0xff` 把 UnityPy 解码后的字符串转回字节（非 ASCII 字节会被 UTF-8 展开破坏数据导致 Spine `readSkeletonData` 错位）。
  - `.atlas` 文本换行需统一为 `\n`（Python 写文件带 `newline='\n'`，JS 侧亦 normalize），避免 Windows 下 `\r\r\n` 使 `TextureAtlas` 错页。

## 3. MasterData 与 AVG 剧本解密及解析

### AES 解密（master-data.bytes 与 avg-master-data）
`FEAPPKCFGPC$$BIHCOBDLBKP` 使用 .NET `AesManaged`（CBC / PKCS7）+ `PasswordDeriveBytes(password, salt)`（SHA1、100 次迭代，盐 4 字节 `[0x93,0x83,0x33,0x72]`）：

1. `PasswordDeriveBytes` 派生 48 字节 `kb`（非标准 PBKDF2，而是 PBKDF1 扩展：`h = SHA1(pw || salt)` 迭代 100 次得 20B，后续块为 `SHA1(ascii(str(idx)) || h)` 拼接）。
2. `key = kb[0:32]`，`iv = kb[32:48]`，AES-256-CBC 解密并去 PKCS7 填充。
3. 密码：
   - 远程主表 `master-data.bytes`：`'Fikv88qzPb'`（自动回退内置密码 `'zVGyaQ6h9tLzqiD5HJQF'`）。
   - AVG 主表（逻辑包 `avgmasterdata` 内 TextAsset `avg-master-data`）：`'zVGyaQ6h9tLzqiD5HJQF'`。

### MasterMemory 二进制布局（`python/parse_master.py`）
解密数据包含一段 msgpack 编码的表索引（连续 `(tableName, [offset, size])` 键值对），随后是按偏移排布的表数据段；每段先跳过 msgpack ext 头（`0xc7/0xc8/0xc9`）与 `0xd2 <uncompressed_size>` 长度头后做 `lz4.block.decompress`（个别小表为未压缩 msgpack），再 `msgpack.unpackb(raw=False, strict_map_key=False)`。

- 主表 84 张（`character_data_info`、`translation_ds`（74,053 行，列序 `[key, zh_TW, en, ja, zh_CN]`，日语为下标 3）、`codex_avg_chapter_info` 等）。
- AVG 主表 2 张：`translation_ds_avg`（含 `AVGDES_*` 日文台词键、`AVGTitle_<storyId>` 标题）与 `avg_view_info`（**19,320 行 = 619 篇剧本的全部播放步**，结构见 `src/catalog.ts` 注释与 `metadata/catalog.json`）。

### 剧本与未解锁资源
- 共 **619 篇**剧本（**619 篇全部含日文**；其中 H 标记 145 篇，覆盖全部 60 名动态 CG 角色对应的未解锁好感/H 剧情）。`storyId = charId*10 + k` 形态如 `40011`（ナイヤ `【毎晩のリラックスタイム】` 45 步）无需玩家解锁即随 `avgmasterdata` 完整下发。
- 全部 **619 篇**编译为独立 JSON 内置进种子（`library/stories/<id>.json`，gzip 后种子包约 2.1MB），`downloaded: true` 开箱即播；角色关联、说话人名（`CHARACTER_NAME_<id>` 查主表翻译，兜底前缀解析）、CG Spine 槽位与动作索引在编译时预解析。
- 互动 H CG：`bundle/interactivecg` 内 130 个 `IteractiveCG_Setting_*` MonoBehaviour，含 `States` / `EndingStates` 的动画名、循环语速、`DialogueKey`（查 `translation_ds`）、语音 `AudioKey`/`VOLoopAudio` 与 `SFXLoopAudio`。全部 130 组台词/说话人预解析后内置进种子（`metadata/zn-icg.json`）。

## 4. 资产懒加载（`media-resolve`）与预下载

支持的 `k`（`GET /games/zonenova/api/media-resolve?k=<kind>&u=<key>`）：

| `k` | `u` 示例 | 来源 bundle 逻辑名 | 返回 |
|---|---|---|---|
| `icon` | `CharIcon_3001` | `ui/icon/characteribundle` 映射的图集包（或单角色包） | `{kind:'file', file:'media/icons/...png'}`（512×512 PNG） |
| `portrait` | `3001` | `prefab/characterspine/portrait/3001` | `{kind:'spine', dir, skel, atlas, pages:[...]}` |
| `cg` | `4001:1`（角色:CG编号1..3） | `prefab/characterspine/cg/<n>/<charId>` | 同上（含 1~4 动作） |
| `bg` | `ch1_BG1` / `AVGHScene_*` | `avgres/bgimageibundle` 映射图集包 | `{kind:'file', file:'media/bg/...png'}` |
| `voice` / `sfx` | `4001_voice_...` / SFX key | `avgres/vo/<cid>`、`sound/charactervo/<cid>` 或 sfx/bgm 映射包 | `{kind:'file', file:'media/voice/*.m4a'}` |
| `bgm` | BGM 逻辑名 | BGM 映射包 | `{kind:'file', file:'media/bgm/*.m4a'}` |

- 资源映射表随种子内置在 `metadata/zn-asset-maps.json`（语音 10,000+ 键全量映射；背景/立绘/CG/图标按逻辑包定位）。解析结果缓存在项目 `library/media/` 下，二次访问直接命中本地磁盘。
- 角色静态头像懒加载（目录页 IntersectionObserver），立绘/CG Spine、剧情背景、语音与互动 CG 均按需解析，无需预先下载数 GB 资源。
- `POST /api/collect`（`{id, scope}`，`scope` 支持 `all/portraits/cg/stories/voices`）在后台 worker 预下载指定角色头像、立绘引用、语音并回写 `library/index.json`（`collected`、`collectedScopes`、`icon`、`voices`）。`POST /api/discover`（拉取新角色/更新目录）重新拉取 `version.json`、`master-data.bytes`、`avgmasterdata`、`interactivecg` 并重建目录与种子缓存。

## 5. Spine 4.1 播放器与前端架构

- **Spine 版本兼容**：本游戏 `.skel` 为 **4.1.24** 二进制，CLH 原有 `pixi-spine@4.0.6`（3.8）与 `@esotericsoftware/spine-pixi-v7`（4.2）均不能直接解析 4.1 二进制。本项目新增精确版本依赖 **`@esotericsoftware/spine-pixi@4.1.57`**（peer Pixi v7 与壳层一致），并在 `tools/build-viewer.ts` 中对 `ids:['zonenova']` 的构建通过 esbuild `alias` 指向 `@esotericsoftware/spine-pixi`，其它游戏不受影响。
- **壳层集成**（不改动共享壳 `app/`）：
  - `viewer/entry.ts` 注册 `profile`（含 `Player` 类、`createView`、`createStoryPlayer`），并在 `window.__znDebug` 暴露调试句柄供自动化断言。
  - `viewer/profile.ts` `ZonenovaSpinePlayer`：供壳层立绘（`.portrait-motion`）与动态 CG 预览（`#inline-motion-stage` / `#motion-dialog`）调用；构造时不覆盖壳层 `position:absolute`，预建 PIXI canvas；通过 `media-resolve` 加载 Spine 4.1 资源；`findShellSelect()` 仅在宿主属于内联预览或动态 CG 弹窗时同步 `#inline-animation-select` / `#animation-select`。
  - `viewer/spine41.ts`：加载与缓存 `.skel`（`SkeletonBinary`）+ `.atlas` + 纹理 PNG（`AtlasAttachmentLoader`），`placeSpine` 用 `skeleton.getBoundsRect()`（与 PIXI localBounds 坐标一致）自适应居中/底部对齐。
  - `viewer/character-view.ts`：兼容壳层页签（鉴赏 `role-panel-presentation`、剧情 `role-panel-stories`、语音 `role-panel-voices`）；在鉴赏页附加 8 个立绘动作按钮（`1_idle` 等）与 130 组**互动 CG 弹窗**入口；语音页附加按需懒解析播放按钮；所有媒体异步替换时校验当前 `characterId` 防止跨角色串改。
  - `viewer/interactive-cg.ts`：全屏互动弹窗（`dialog.zn-icg-dialog`），阶段按 `ClicksToActiveState` / `ClicksToIntenseState` / `ClicksToFinish` 阈值升级并支持手动跳转 5 个阶段（3 常规 + 2 Ending），播放循环娇喘/音效、点击一次性语音与阶段 `DialogueKey` 台词，显示点击进度条。
  - `viewer/story-player.ts`：1280×720 虚拟舞台自适应缩放，多槽位 Spine（角色立绘 + H CG `lt=2`）复用不闪烁、背景淡入、BGM / 主语音 / 副语音 / 一次性与循环音效、`anim`/`animMap` 动作指令、镜头震动/淡入淡出、日 / 简中切换、剧情回放（backlog）、自动播放、位置记忆；槽位内 Spine / 背景 / 音频全部经 `media-resolve` 按需懒解析。
- **依赖**：Python 需 `UnityPy`、`Pillow`、`pycryptodome`、`lz4`、`msgpack`（见 `requirements.txt`；亦可用 `tools/setup-python.ts` 初始化隔离环境，Python 解释器可用 `ZONENOVA_PYTHON` 指定）。Python worker 池常驻并 `unref()`，`closeUnityWorkers()` 可回收。

## 6. 验证记录（2026-12-26）

- `npx tsc --noEmit`：`games/zonenova` 0 错误；`npm test`：全仓库通过（含 `tests/zonenova.test.ts` 6 项）。
- 浏览器 CDP 真实鼠标 E2E（1440×960）17/17 通过：目录 74 角色 + 头像懒加载（512×512）→ 角色 `4001` 立绘 Spine 动画与动作按钮切换（`1_idle`→`3_idle`）→ 内联动态 CG 页签与下拉切到动作 4 → 互动 CG 弹窗真实鼠标点击 12 次推进阶段（进度条 `7 / 10`、`70%`，无 `0/0` bug）→ 语音页真实点击播放 m4a（`paused:false`、时长读取正常）→ 主线剧情 11（3 立绘 + 背景 `ch1_BG1.png` + 日文台词）→「下一句」推进与「简中」切换 → 未解锁 H 剧情 `40011` 在剧情播放器内加载 `4001` CG Spine 并播到第 8 句语音 `4001_voice_hcg_player_nickname`；全程 0 页面 JS 异常、0 本地 HTTP ≥400 响应、0 非预期 `console.error`。
