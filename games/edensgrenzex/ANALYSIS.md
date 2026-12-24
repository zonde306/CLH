# エデンズリッターグレンツェX（edensgrenzex）适配分析

调查与适配对象：`https://play.games.dmm.co.jp/game/edensgrenzex`（DMM R18 浏览器版，台服/繁中数据包）。

## 1. 核心结论（原始调查问题）

| 问题 | 结论 |
| --- | --- |
| 下载资源是否需要鉴权（特别是剧本） | **完全不需要**。无需 DMM 登录、无需 Cookie、无需 token。全部资源走公开 CDN，剧本明文包含在公开可下的 `setting/TW` 主数据包内。 |
| 资源 CDN 是否限制 IP | **不限制日本 IP**。实测中国直连（出口 `116.253.0.137`）与 JP 代理（`127.0.0.1:11080`，出口 `139.162.92.123`）均 200 且内容一致。注意服务器有**请求头限制**（见下）。 |
| 资源是否加密 | 立绘、CG、背景、语音、BGM 的 AssetBundle 均为**明文 UnityFS**；只有主数据总包 `setting/TW` 有轻量封装。 |
| 如果加密解密难度如何 | **极低**。`setting/TW` 只是 `AES-256-CBC(PKCS7)` 加密一层 base64 文本（解密后再 base64 decode 即标准 `UnityFS`），密钥和 IV 硬编码在公开 WebGL 客户端 `webgl.wasm` 中。无按用户派生、无完整性校验、无在线密钥接口。 |

## 2. CDN 与 URL 规则

- CDN Base：`https://eg-patch.funyoursjapan.pink/res_2021`
- 版本清单：`GET /res_2021/version/version-webgl.xml`（XML，字段 `AssetKey`、`AssetVer`、`AssetSize` 等，含数万个条目）。
- **下载 URL 映射**（已实测）：
  `https://eg-patch.funyoursjapan.pink/res_2021/webgl/` + `AssetKey` 去掉 `PatchRes/` 前缀、`/` 替换为 `_`、全小写 + `?v=<AssetVer>`。
  - `PatchRes/MERC/PIC/101011` → `webgl/merc_pic_101001?v=...`（角色立绘+表情部件包）
  - `PatchRes/BG/DialogBG/cg_101011_1_0` 或 `bg_...` → `webgl/bg_dialogbg_cg_101011_1_0?v=...`（背景与 CG，1280×720）
  - `PatchRes/VOICE/101001_ep01` → `webgl/voice_101001_ep01?v=...`（语音包，AAC/M4A AudioClip）
  - `PatchRes/BGM/ER1_bgm03` → `webgl/bgm_er1_bgm03?v=...`（BGM 包）
  - `setting/TW` → `webgl/setting_tw?v=...`（约 56 MB 加密主数据包）
- **HTTP 陷阱**：
  - 不支持 `HEAD`（一律 403）；带 `Range` 请求也 403；Python `urllib` 默认 UA（`Python-urllib/...`）403。
  - `GET` + `User-Agent: Mozilla/5.0`（或 Node 默认 undici UA）完整下载返回 200。适配器统一通过 `wrapFetchWithUa` 附加 `User-Agent: Mozilla/5.0`，且不发送 `Range`。
  - 实际响应字节数与清单 `AssetSize` 略有出入，因此下载时不把 `AssetSize` 作为硬校验条件。

## 3. 主数据包 `setting/TW` 解密

1. 下载得到 `N` 字节密文。
2. `AES-256-CBC`（PKCS#7 padding）解密：
   - Key（Base64）：`Q+fJL/+j3vCNg1ckuVo5Xz/FqRIh2a5DZeQM5p04DL4=`（32 字节）
   - IV（Base64）：`uspyzGMP3+nRjEcpuU2Wsw==`（16 字节）
3. 解密结果是 UTF-8 文本（首尾可能有空白，`.trim()`），做 Base64 解码。
4. 得到以 `UnityFS` 开头的标准 AssetBundle（版本 `2022.3.x`），直接用 UnityPy 读取其中的 `TextAsset`（XML 表）。

## 4. 主数据与剧情结构

关键 `TextAsset` XML 表（行标签名与根下表名对应，属性为列名）：

- `herobook`：角色主表（`id` 如 `101001`、`name`、`cv`、`illustrator` 画师）。
- `herogroup`：角色组（含 `vpack` 默认语音组等）。
- `cg_pic`：CG 归属表，`page` 为 `'角色'`（`id` = 角色 6 位 id）或 `'SKIN'`（`id` = 8 位皮肤 group_id），`cg_pic1`、`cg_pic2`… 为 `/` 分隔的 `cg_...` 名称。
- `favor`：角色好感度/回忆配置（`hero_id`、`memo_cg1..3` 等）。
- `skin_setting`：皮肤配置（`group_id`、`skin_name`、`use_hero_id` 关联基础角色、`h_cg1..3` 皮肤 H CG 或前缀、`h_dialog*` 等）。
- `herostory` / `favorstory` / `reviewstory` 等剧本目录表：
  - 角色回忆、好感度、皮肤剧情：`dialog_id`（起点对白 id）→ 剧情链。
  - `reviewstory`：主线与活动剧情（`type` 分布：`主線` 570、`活動` 2243、`DS` 634、`未來篇` 104、`特別劇情` 7），共 **3558** 条。
- 对白/演出指令表（`dialog*` 等）由 `python/unity_export.py` 解析为 `steps`：
  - 每步含 `speaker`、`text`、`stage`（`[{code, face, pos}]`，`pos` -1/0/1 对应左/中/右）、`background`、`bgm`、`effect`、`voice` + `voicePack`。
  - 语音文件在 `VOICE/<voicePack>` bundle 内以 clip 名存储。
- **立绘表情合成**：`MERC/PIC/<code>` bundle 内含基础身体 Sprite 和编号为 1..N 的表情差分部件 Sprite；导出时由 Python（UnityPy + numpy/PIL）按部件锚点叠合为完整立绘 `images/<code>/face-<n>.png`（不同角色 1~10 种表情），非目录角色/NPC/怪物立绘放 `stage/<code>/face-<n>.png` 供剧情舞台调用。

## 5. 适配实现结构

- `src/source.ts`：URL 生成、清单过滤解析（仅跟踪立绘/背景/语音/BGM/setting）、`setting/TW` 解密、UA 包装。
- `python/unity_export.py` + `src/unity.ts`：子进程执行 Python（优先 `.tools/python/edensgrenzex` 虚拟环境），子命令 `tables`、`portraits`、`images`、`audio`；剧情链缓存于 `cache/tables/chains/`（角色按 `role_<id>.json` 分文件，`main` 为连续 `review_0..7.json`），汇总为 `chains-summary.json`。
- `src/catalog-sync.ts`：同步主数据并构建 529 个目录项（528 名角色 + `main`「主线与活动剧情」）。角色合并 `cg_pic`、`favor`、皮肤 CG 与剧情 CG；主线按 `主線/活動/DS/未來篇/特別劇情` 分类筛选。
- `src/collect.ts`：按角色与 `scope`（`all` / `portraits` / `cg` / `stories`）汇总需要的 bundle，用 `downloadUrls` 下载到 CLH pack cache 后镜像到 `cache/bundles/*.unityfs`，再增量 `extract` 到 `library/`。
  - `all` 下载立绘、CG、剧情背景、语音包与 BGM；`stories` 下载立绘与背景（剧本本地生成 JSON，不下载语音包）。
- `src/index.ts`：`/api/collect`（单角色）、`/api/discover`（更新目录与资源版本）、`/api/status`。
- `viewer/`：注册独立剧情播放器 `eg-story`（舞台多立绘站位、表情立绘切换、背景、闪白/淡入/震动/黑白特效、BGM 循环与语音播放、进度记忆），开启画师筛选（`features.artists`），`main` 路由自动进入 `stories` 页。
- `tools/build-seed.ts`：在临时干净目录构建 `seed/catalog.json.gz`（只含目录与未下载元数据，`storiesDownloaded: 0`）。

## 6. 验证记录

- `npm run setup:python -- edensgrenzex`：建立 `.tools/python/edensgrenzex`（依赖 `UnityPy==1.25.4`、`numpy>=1.26`）。
- `npm run typecheck`、`npm test`（含 `tests/edensgrenzex.test.ts` 7 项离线测试）：全部通过。
- 真实下载 `101001`（全量 `all`）与 `101011`（剧情 `stories`）通过 HTTP 服务接口完成，0 失败；已下载角色的立绘、CG、语音、剧情 JSON 在后续其他角色更新后完整保留。
- 浏览器（Playwright MCP）实测 `/games/edensgrenzex/`：529 个目录项、画师下拉、表情 tab、CG 画廊与剧情播放器（背景 1280×720 + 舞台立绘 + 角色合成表情立绘 + 文本/BGM）正常加载，无 console error。
