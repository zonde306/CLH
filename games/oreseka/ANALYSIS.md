# OreSeka（俺が世界で唯一の鍛冶師になった？／オレ鍛冶）适配与资源调查文档

- 游戏 ID：`oreseka`
- 官方入口：`https://play.games.dmm.co.jp/game/oresekaikaji_234485`
- 引擎与渲染：**Unity 2022.3 WebGL + Addressables**，角色动态立绘与 R18 动态场景均为 **Spine 4.1.24**（二进制 `.skel` + `.atlas` + PNG 图集）。
- 适配形态：游戏后端适配器（`src/index.ts`，`createService` + `initializeData`）+ 独立构建的 viewer 模块（`dist/module.js`，不修改共享壳代码），Spine 4.1 用 `@esotericsoftware/spine-pixi`（`spine-pixi` 配套 Spine Core 4.1 运行时）。

---

## 1. 核心调查结论（鉴权 / 未解锁内容 / IP / 加密）

| 调查项 | 结论 |
| --- | --- |
| **下载资源是否需要鉴权** | **不需要**。CDN 与版本/维护查询接口均完全匿名公开，任何请求无需 Cookie、Token、Referer 签名或登录态。适配完全不依赖 DMM 网页会话或游戏业务 API。 |
| **能否拉取未解锁剧本与未解锁资产** | **可以全量匿名拉取**。剧本主数据（含全部主线与 H 剧情）以及全部 R18 Spine 模型 bundle 都直接存放在公开 CDN 上；客户端的“解锁”只是游戏内进度/UI 判断。我们在零账号零 Cookie 条件下解析并内置了全部 **72 篇日文剧本（44 篇主线 + 28 篇 H 剧情）** 与 **28 组 R18 Spine 模型 bundle**（未解锁内容同样可读）。 |
| **资源 CDN 是否限制 IP** | 实测 CDN 直连 HTTP 200，**未发现地域 IP 封锁**，也不要求特殊代理。若个别用户本地网络直连不稳定，适配器支持环境变量 `ORESEKA_PROXY` 指定代理。 |
| **资源是否加密** | **未加密**。所有 bundle 均为标准明文 **UnityFS**（UnityPy 可直接 `UnityPy.load` 打开）；剧本与角色配置在 bundle 内以明文 TextAsset / 配置资产保存（日文原文）；Spine `.skel` 是标准未加密 Spine 4.1 二进制，贴图为普通 PNG，音频为 AAC（导出 `.m4a` 浏览器原生可播）。 |
| **若加密的解密难度** | 不适用（**零加密，无 AES/异或/自定义密钥派生**）。工程难点不在解密，而在 Addressables 逻辑资源名 → 带哈希 bundle 文件名的映射规则与剧情时间轴字段还原（已完成）。 |

### CDN 与版本接口

- 默认资源根：`https://ntr-resource-prod-jp.astra-futura.com/WebGL`（可用环境变量 `ORESEKA_CDN_BASE` 覆盖）。
- 维护/版本查询（匿名 GET，返回当前线上资源版本与 CDN 根）：
  `https://ntr-game-server.astra-futura.com/ntr-gateway/info/maintenance_info?type=1&version=1.2.0&resourceType=17`
- 默认资源版本号：`10131`（`src/config.ts` 的 `DEFAULT_RESOURCE_VERSION`，运行时以维护接口返回值动态刷新，环境变量 `ORESEKA_RESOURCE_VERSION` 可强制指定）。
- 拉取器：`src/source.ts` 支持直连、失败重试（最多 5 次）与可选 `proxyUrl`（环境变量 `ORESEKA_PROXY`）。

---

## 2. 资源规模与映射规则

### 目录与内容统计

- **目录项 31 个**：30 名可操作/剧情角色（`c01`…`c30`，含 `レオナ`、`桃瀬晴奈`、`ルルカ`、`ノーラ`、`天城莉奈`、`ヘルガ`、`九重雪乃`、`白虎鈴`、`ナディア・スターコード`、`ソーダ`、`オフィーリア・ドーンライト`、`神代凛` 等）+ 合集入口 `main`（收录全部 72 篇内置剧情）。
- **动态立绘**：30 组 Spine 4.1 立绘模型，动作以 `idle` / `special` 为主（个别角色仅 `idle`），在 `Player.load` 时自动同步真实动作到下拉框并生成动作切换按钮。
- **R18 动态 CG（Spine）**：28 组 R18 Spine bundle（`u = "<cnum>:<pose>"`，如 `9:1`、`9:2`），每个 bundle 内取主 `.skel`（忽略几 KB 的 `Story2_2` 粒子特效骨架）；各模型动画名不完全相同（如 `normal/harder/dash/done` 或 `normal/harder1/harder2/done/spurt`），viewer 自动读取并填充 `normal` 等真实动作列表。
- **静态卡面与情景图**：`C01_01` 类头像 Sprite、`C01_01_L` 类卡面大图 Sprite、`thumbnail_cXX_YY` 类情景 CG 缩略图（共 40 张背景/情景图映射）。
- **内置剧本 72 篇**（`library/stories/*.json`，已打进 `seed/catalog.json.gz`，解压后约 180 KB 种子）：
  - 原始时间轴表 `StoryTimeLineData_18_jp` 共含 74 个 StoryID，过滤掉含中文开发测试文案等非日文正式条目的 2 条后，内置正式日文剧本共 **72 篇**（44 主线 + 28 H 剧情）。
  - 44 篇 `メインストーリー`（主线，`main` 下全部可见，各角色详情页也会按关联列出）。
  - 28 篇 `H ストーリー`（角色 R18 剧情），时间轴含 R18 Spine 切换动作指令（数字 `'1'..'8'` 或 `normal/harder/...`）、背景、立绘、BGM、角色配音与循环情景喘息（`MOAN_*`）。
- **音频**：
  - 角色语音：30 个角色语音 bundle，导出 210 条 `.m4a`，落盘后由壳原生 `<audio>` 直接播放。
  - 剧情配音：`Audio-StoryVoice/JP/Character/<groupId>/xxx.mp3` 按角色映射到对应 `storyVoiceBundle`；主线 `Audio-StoryVoice/JP/Main/<ch>/<id>.mp3` 映射到按文件拆分的 `main_chX_assets_audio-storyvoice_jp_main_..._<32hex>.bundle`（32 位哈希逐文件 bundle 通过候选名精确正则匹配）。
  - BGM：`Audio-BGM/BGM/<name>.mp3` 映射到 `audio_assets_audio-bgm_bgm_<name>_<hash>.bundle`（支持文件名含单引号、空格，如 `THE NORTH'S SECRET WALTZ.mp3`）。
  - 全量核对：72 篇剧本中 **2,479 处** `voice`/`moan` 引用 **0 个未解析**，共涉及 163 个资源 bundle。

### Spine 4.1 浏览器端加载

`viewer/spine41.ts` 使用 `@esotericsoftware/spine-pixi`（`Spine` / `SpineTexture`）与配套 `spine-core` 的 `TextureAtlas`、`AtlasAttachmentLoader`、`SkeletonBinary`：
- 必须首行 `import '@pixi/unsafe-eval'`（宿主 CSP 下 PIXI `new Application` 需要）。
- `new Spine(assetData.skeletonData, { autoUpdate: false })`，由 player/story 循环手动 `sp.update(dt)` 驱动；页面图集按 Spine 4.1 atlas 页属性设置 `alphaMode`（PMA / STRAIGHT）。
- 注意项目里不要误用只支持 Spine 4.2 的 `@esotericsoftware/spine-pixi-v7`。

---

## 3. 适配文件与接口说明

```
games/oreseka/
├── game.json
├── requirements.txt              # UnityPy>=1.10, Pillow>=9.0
├── seed/catalog.json.gz          # 内置 31 目录项 + 72 篇剧本 + 映射表（~178KB gzip）
├── src/
│   ├── config.ts                 # CDN/维护接口常量、SCOPES、环境变量
│   ├── source.ts                 # 匿名 HTTP/HTTPS 下载、bundle 缓存与重试
│   ├── catalog.ts                # 配置/剧情解析、角色与剧本构建、种子与库写出
│   ├── unity.ts                  # Python UnityPy 持久 worker 池（spine/audio/image/list）
│   ├── media.ts                  # media-resolve（portrait/r18/bg/bgm/voice/icon）
│   ├── collect.ts                # collect 各 scope 下载/导出任务
│   └── index.ts                  # createService / createDiscoveryService / initializeData / extract
├── python/
│   └── unity_export.py           # JSON-lines worker；写盘原子替换重试 + 已存在文件跳过（防并发冲突）
├── tools/
│   └── e2e.mjs                   # 零依赖 Node CDP E2E（独立 8807 server + 9337 Chrome，结束自动清理）
└── viewer/
    ├── entry.ts                  # CharacterVault.register('oreseka', profile) 顶层同步注册
    ├── profile.ts                # 壳 profile 契约 + Spine 4.1 内联/放大鉴赏 Player
    ├── spine41.ts                # media-resolve 客户端与 Spine 4.1 资源加载/排布
    ├── character-view.ts         # 立绘动作按钮、动态 CG 快速预览跳转栏
    ├── story-player.ts           # ADV 剧情播放器（内嵌 R18 Spine、BGM/喘息/语音、记录/自动/全屏）
    └── styles.css
```

### HTTP API（挂在 `/games/oreseka/api/...` 下）

- `GET /api/media-resolve?k=<kind>&u=<id>`：`kind ∈ {portrait, r18, bg, bgm, voice, icon}`。
  - `portrait`: `u` 为角色序号 `1`…`30`（或 `c01` 规范化），返回 `{ kind:'spine', skel, atlas, pages }`（路径相对 `library/`）。
  - `r18`: `u` 为 `"<cnum>:<pose>"`（如 `"1:1"`），同上返回 Spine 资产组。
  - `voice` / `bgm`：传入剧本原始路径（如 `Audio-StoryVoice/JP/...`、`Audio-BGM/BGM/...`），返回导出后的 `{ kind:'file', file:'media/voice/.../*.m4a' }`。
- `POST /api/collect`：支持 `{ id, scope }`（`all` / `portraits` / `cg` / `motions` / `voices` / `stories`），校验参数并加锁后返回 202，进度落盘供轮询。并发写 PNG/M4A 冲突通过「已存在文件跳过 + `os.replace` 重试」解决。
- `POST /api/discover`：重新同步线上版本与目录，更新内置剧本与映射表。
- `initializeData(root)`：首次恢复种子（仅补缺，`wx` 不覆盖已有文件），并异步补齐头像、卡面、情景图与角色语音（已存在文件自动跳过）。

### StoryPlayer 行为

- 普通主线步骤：清晰背景图（`SceneBack` 等）+ 立绘 Spine（底部对齐）+ 日文原文 + 说话人（`Player` 显示为 `オレ`）+ 角色配音 + BGM。
- R18 步骤：内嵌渲染对应角色的 R18 Spine（实时循环播放对应动作），背景自动切换为该角色对应情景 CG 的柔和虚化底（`.or-bg-soft`），循环播放当前 `MOAN_*` 情景喘息并叠加单句配音；带台词记录（可点击跳转）、自动播放、语音/BGM 开关、进度记忆与全屏。

---

## 4. 验证记录

- `npx tsc --noEmit`：通过（exit 0）。
- `npm test`：**122/122 通过**（含新增 `tests/oreseka.test.ts` 4 项：ID/scope 校验与语音/BGM 映射、剧本 JSON 构建、种子完整性与独立空目录恢复、`createService` 参数校验）。
- 种子独立空目录恢复测试：恢复到临时空目录后 `library/index.json` 含 31 个目录项，`library/stories/` 含 72 篇剧本且含 `defaultCg`。
- 端到端浏览器测试：`node --import tsx games/oreseka/tools/e2e.mjs` **13/13 通过，0 未捕获 JS 异常**：
  1. 图鉴 30 个头像加载；
  2. 立绘 Spine 4.1 渲染并同步 `idle`/`special` 动作按钮；
  3. 卡面静态大图切换；
  4. R18 动态模型 Pose 1 加载并同步 `dash/done/harder/normal` 下拉动作；
  5. 动作切换 `harder` 生效；
  6. Pose 2 切换渲染；
  7. 静态卡面与情景 CG 画廊加载；
  8. 角色语音 `.m4a` 点击正常播放（`paused:false`）；
  9. 主线剧情（日文文本 + 背景 + Spine 立绘 + BGM）渲染；
  10. 剧情推进与台词记录面板；
  11. R18 剧情内嵌 R18 Spine 播放且 `MOAN_IDLE.m4a` 正常循环播放（`moanPaused:false`）；
  12. `POST /api/collect`（`c02` `all`）异步任务最终状态 `ready`（`failed=0`）；
  13. 全程 0 浏览器未捕获 JS 异常。
