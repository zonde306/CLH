# 勇者なんてお断り！（yuushax）适配说明

## 1. 资源、鉴权与加密调查结论

- **游戏地址**：`https://play.games.dmm.co.jp/game/yuusyananteokotowarix_262731`（R18 HTML5 版），实际客户端源站为 **`https://isekai.ingame.jp`**。
- **下载资源是否需要鉴权**：**完全不需要**。`isekai.ingame.jp` 的 `manifest.json`、版本压缩包 `ver.zip`、配置表 `config.zz`、Spine/DragonBones 骨骼（`.dbbin` / `.ske.json`）、贴图集（`tex.json` / `tex.png`）、立绘与 CG（`ui_res/...`）与语音 mp3 全部匿名 HTTP 200 可直接下载。
- **未解锁剧本能否拉取**：
  - 游戏剧情对话大量以 HTML5 事件/内嵌配置表形式直接下发在客户端 `config.zz` 中（包括未解锁的 R18 约会阶段、女神祝福、深淵塔、回忆卡、皮肤剧情等）。
  - R18 动态场景包（`HeroDatingWelfareSpecialConfig` 的 `YH_*` 与 `HeroUniversitySpecialWelfareConfig` 的 `XZlv*` 共 50 个 `thirdUrl` JSON）位于 CDN **`https://isekai-x-resource.ingame.jp/resources/...`**，也是**匿名公开直链**，无需登录、无需进度解锁即可全量获取（包含完整台词文本 `txt` 与语音路径 `mp3`）。
- **CDN 是否限制 IP / 地域**：**不限制 IP**（中国大陆直连可通），但跨境直连速度很慢（约 8KB/s，单张大图数十秒甚至超时）。本适配下载层（`src/source.ts`）默认优先走本地 SOCKS5 代理 `socks5h://127.0.0.1:1080`（实测速度提升数十倍），代理不可用时自动回退直连/`fetchModuleResource`，并对 `/resources/` ↔ `/resources-test/` 与镜像域名做多候选容错。若运行环境不在本机或代理端口不同，可在 `DEFAULT_SOCKS5` 调整或让其回退。
- **资源是否加密 / 解密难度**：**无加密**。
  - `config.zz` 与 `ver.zip` 只是普通 ZIP（内嵌 `config.json` / `verc.json`），无 AES/异或混淆，直接解压即可得到明文日文 JSON。
  - 骨骼模型为 DragonBones 5.x **标准 `.dbbin` 二进制**（魔数 `DBDT` + 长度前缀 JSON 头 + 二进制块），CLH 使用的 `@md5crypt/dragonbones-pixi` 内置 `BinaryDataParser` 原生解析；部分第三方模型提供 `.ske.json` 纯 JSON。完全不需要逆向密钥或 hook 客户端。

## 2. 内容规模（内置种子 `seed/catalog.json.gz`，约 0.27MB）

- **85 个目录项**：81 位英雄角色 + 4 个总览入口（`main` 全剧情与回忆图鉴、`goddess` 幻梦女神、`university` 学园福利全收录、`dating` 约会福利全收录）。
- **209 篇完整剧本**（全部明文内置在种子中，含文本、立绘/背景/CG 引用与配音索引）：
  - 每位英雄：角色背景故事（资料 + 简介 + 台词）与「语音剧场」（约会/学园配音合辑），另有皮肤剧情、女神祝福 6 章、女神阶段私语、深淵塔回顾剧情、回忆卡剧情、序章新手引导对话、战斗喊话台词集。
- **动态与静态素材索引**（图片/音频/模型不打包进种子，按需从官方 CDN 拉取并缓存到 `<root>/library/media/`）：
  - 立绘页签 356 个（每位英雄首个页签为 DragonBones 动态立绘，其余为高清主视觉图与透明立绘）。
  - 动态场景模型 420 项（涵盖 319 个唯一 DragonBones 模型：`hero` 立绘骨架、`fuli` 学园/约会福利骨架、`effect` 女神特效立绘、`third/YH_*` 与 `third/XZlv*` R18 多阶段场景）。
  - CG 静态图 893 项、角色/剧情语音索引 675 项、外部 R18 配音（`ext-*`）与 BGM（`bgm_zc`、`bgm01` 等 8 首）。

## 3. 播放器与交互实现

- **DragonBones 舞台（`viewer/dragonbones.ts`）**：使用 `@md5crypt/dragonbones-pixi`（兼容项目 `pixi.js@7.4.3`），支持 `.dbbin` 二进制骨骼解析、`BaseTexture` 图集绑定、LRU 模型缓存（最多 6 个）、动作下拉切换、点击/「触摸」切换动作。
  - **动态场景剧场模式**：内置原台词字幕（自动清洗 `|C:0x...&T:文字|` 富文本标签）与对应语音播放，按官方 `effectCnt` 与台词行数比例自动轮换 `effectN` 动作，提供「上句 / 下句 / 触摸 / 暂停连播 / 语音开关 / BGM 选择」控制条；切换动作下拉可进入手动循环预览。
  - **按需拉取**：模型 `ske.bin`/`tex.json`/`tex.png`、背景图、语音统一通过 `GET /games/yuushax/api/media-resolve?k=...&u=...` 首次访问落盘并返回本地 `library/` 路径；静态立绘页签或语音按钮直接由壳 `<img>`/`<audio>` 触发 404 时，`viewer/character-view.ts` 的捕获阶段监听会自动调 `media-resolve` 拉取并重试（加时间戳破缓存）。
- **剧本播放器（`viewer/story-player.ts`）**：左侧 16:9 舞台（背景/CG 图 + 立绘/DragonBones 动态模型 + 底部对话框 + 分支选项标签 + 语音徽标），右侧可点击跳转的完整台词目录；自动切换行 BGM（默认开）与配音，记忆阅读位置（`localStorage`），支持键盘左右方向键/空格翻页与自动播放。剧本 JSON 内置在 `library/stories/*.json`，离线即可打开阅读文本。

## 4. 同步、下载与测试

- `initializeData` 在全新空目录自动从 `seed/catalog.json.gz` 恢复全部目录与剧本。
- 拉取新角色/更新目录（`discover` / 壳「拉取新角色」按钮）：`src/index.ts` 重新拉取线上 `manifest.json` → `ver.zip` → `config.zz` 与 50 个 R18 场景包 JSON，增量解析模型动作头（HTTP Range 前 120KB 读取 `.dbbin` 头部 JSON，缓存于 `state/model-peeks.json`），合并新旧目录与剧本并刷新 `downloaded` 标志。
- 批量下载（`POST /api/collect`）：支持按角色或 `all`、按 `scope`（`all/portraits/motions/cg/stories/voices`）并发 5 下载，进度写 `state/collect-status.json` 供 `/api/status` 轮询。
- 测试：`tests/yuushax.test.ts`（5 项单元/接口/真实下载测试，已纳入全仓 109 项测试全部通过）；`tools/build-seed.ts` 重新生成种子；`tools/e2e.mjs` 为 Chrome CDP 真实交互 E2E（20/20 通过、0 未捕获 JS 异常，覆盖动态立绘、静态立绘自动下载、动态 CG 字幕/动作切换/放大弹窗、R18 XZlv 场景、剧本播放器、语音点击自动拉取、后台 `background-worker` 批量语音下载）。
