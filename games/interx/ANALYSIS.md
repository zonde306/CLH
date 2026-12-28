# 丞相开战了（interx）适配与技术文档

- 适配目录：`games/interx/`
- 官方 DMM 入口：`https://play.games.dmm.co.jp/game/interx_92458763`
- 技术栈：Laya / Egret 风格 HTML5（`default.res.json` + `assets/`）+ DragonBones **5.0 JSON**（`*_ske.json` + `*_tex.json` + `*_tex.png`，每个模型单个 `daiji` 待机动作）
- 模块构建：`node --import tsx -e "import('./tools/build-viewer.ts').then(m=>m.buildViewer({ids:['interx'],shell:false}))"`
- 种子重建：`node --import tsx games/interx/tools/build-seed.ts`（`INTERX_PROJECT_ROOT` 可指定临时数据目录，`--force` 强制刷新）
- 单元测试：`node --import tsx --test tests/interx.test.ts`
- E2E：`node --import tsx games/interx/tools/e2e.mjs`（要求 Chrome CDP `:9333`，截图/结果在 `parsed-data/interx/state/e2e-result.json`）

## 1. 资源 CDN、鉴权与加密结论（已实测）

| 项目 | 结论 |
| --- | --- |
| 主资源 CDN | `https://interfracta-cdn.ingame.jp/jjzhjH5/v2/resource`（`default.res.json` + `assets/...`） |
| 鉴权 / Cookie / Token | **完全不需要**，`curl` / Node 匿名 GET 直接返回 `200` / `206`（支持 Range） |
| IP 地域限制 | **无地域封锁**。中国大陆直连可访问（约 3–4s），走本地 SOCKS5 `127.0.0.1:1080` 更快（约 1s）；`src/source.ts` 优先 SOCKS5、失败回退直连 |
| 加密 | **无加密**。`default.res.json` 明文 JSON、`data1~4.zip` 是普通 ZIP（内含单 XML 表）、图片 PNG/JPEG、音频 MP3、骨骼 JSON/贴图、视频为 HLS（AES-128 标准加密但 key 完全公开） |
| 未解锁剧本 / 资产能否全量拉取 | **可以全量拉取**。全部 118 篇剧本（新手引导/遭遇剧情/主线剧情）、100 个皮肤模型、立绘、CG、语音、72 个夜伽回想视频全部在公开 CDN，无需登录、无需通关/好感解锁 |

### 数据表入口（`src/source.ts`）
1. `GET {RESOURCE_BASE}/default.res.json` → `{ resources: [{ url, type, name }] }`（约 1.2 MB，清单中列出全部 `assets/...` 路径）。
2. `GET {RESOURCE_BASE}/assets/5xml/data1.zip` ~ `data4.zip` → 每个 ZIP 单个 XML，`<table name="..."><row><field>值</field>…`，共 75 张表；合并顺序与游戏 `Common.getXML()` 一致：`data1 → data2 → data3 → data4` 后者覆盖前者。
   - 关键表：`hero_list`(64) / `hero_skin`(100) / `story`(291 行/118 篇) / `assassins_role`(18) / `assassins_video`(72) / `assassins_scene`(6) / `lord_skin`(3) / `lord_chapter`(72) / `guide_main`(250)。
   - 文本字段：`story.content` 为日文原句，含 `[br]` 换行与 `{0}` `{1}` 占位符（对应 `txt_colour` 的 `;` 分列值），需清洗替换后展示。
3. 视频（夜伽回想 MP4）：不直接暴露 MP4 文件，需走 HLS SDK 接口：
   - `POST https://jcbgame.com/api/Sdkinfogm/getSdk`，JSON body `{ gameid:'ingameRPG5854320088', token:'', gameParam:'mp4_#<name>' }`，匿名返回 `{data:{serviceUrl, serviceToken(JWT), resourceId, ...}}`。
   - `param = base64(AES-128-ECB(key = serviceToken 末 16 字节, rel = 'jiaojie_new/remote/other1/mp4/<name>'))`。
   - `GET {serviceUrl}/videos/m3u8/jiaojie_new/master.m3u8?token=…&resourceId=…&param=…` → 变体播放列表（通常 `other1` 指向 1080p 完整视频，`normal` 为备选），分片 AES-128-CBC 加密，key 在同域 `#EXT-X-KEY URI` 公开可取，IV 为 `#EXT-X-IV` 或 media sequence 号；解密后拼接 TS，用 ffmpeg 转封装 MP4（`-c copy -bsf:a aac_adtstoasc -movflags +faststart`）。实测 `dongzhuocg0102` 约 20 MB / 16 s / 51 s 1080p MP4。
   - `src/source.ts` 中 `downloadHls(primaryName, fallbackName)` 依次尝试 `other1 + sdk2名`、`normal + sdk名`、`other1 + sdk名`，token 过期（401/403）自动刷新 SDK 重试。

## 2. 内容盘点与映射（共 68 个图鉴项）

- **`main`（世界剧情与总览）**：99 篇 `tutorial`(68) + `opening`(31) 故事；3 位领主动态立绘页签；全部 104 个剧情语音 + 6 个领主语音 + 9 首 BGM（`snd0..8`）试听（共 113 条 voices）。
- **64 位英雄 `hero-<id>`**（`hero_list.id`，稀有度 `quality`→`cai/hong/cheng/zi/lan` 5 档）：
  - 名字来自 `hero_list.name`（日文）；简介 `intro` + `intro2`。
  - 立绘页签：每个 `hero_skin`（共 100 皮，每英雄 1~2 皮）生成 `dyn-<skinId>`（`<pic>_l` DragonBones 模型 + 背景 `0img/203/<skin.background>.jpg`）与 `img-<skinId>`（静态立绘 `0img/role5/<pic>_5.png`）。
  - 头像 `icon`：`0img/role4/<initialPic>_4.png`。
  - 18 位有 `assassins_role` 的英雄：
    - **CG**：4 张视频封面 `0img/tongquet/<assassins_video.pic>.png`；
    - **动态 CG / 视频**：4 个 `kind:'video'` motion（`hls:<sdk2名>`，poster/bg 为封面，`file: motion-<hid>-video-<video>`）；
    - **夜伽互动**：2 个 `kind:'scene'` motion（`flowers_talk` / `interaction_talk` 按 `|` 分句为 `lines`，`modelRef=<初始模型>`，背景取 `assassins_scene` 前两张，`effectCnt:1`，`animations:['daiji']`；Player 用 8 秒 watchdog 连播轮换台词）。
  - 185 个遭遇故事按 `npc_pic`（如 `lvlingqi_l`）→ `hero_skin.pic + '_l'` 归属到 12 位英雄的 `storyIds`。
- **3 位领主 `lord-<id>`**（`lord_skin`：ルーチェ/ソル/ノワール，稀有度 `cai`）：
  - 动态立绘 `<pic>_l`（`luqie_l` / `suoer_l` / `nuowa_l`）、静态立绘；
  - 24 章封面 `0img/lordChapter/<lord_chapter.pic>.jpg` 作为 CG；
  - 24 个 `kind:'video'` motion（`lord_chapter.sdk/sdk2`）；
  - 2 条领主语音 `voice1` / `voice2`（`TUT_Dime0N_002/003`）。
  - 注意：`luqie_l2` 资源不全（仅 tex 无 ske），勿使用，统一 `<pic>_l`。
- **剧本（118 篇 / 291 行，`stories/s<story_id>.json`）**：
  - `story_id` 分类：`<1000` 新手引导（`bg 0img/203/203_1_bg25.jpg`）、`1000..9999` 遭遇剧情（`bg7.jpg`，模型 `npc_pic`）、`>=10000` 主线剧情（`bg200.jpg`）。
  - 每行 `{ name, text, voice?, model? }`：`npc_pic='guider_npc'` 映射 `luqie_l`；`npc_name` 为 `あなた` 时隐藏模型；`voice` 为音频 key（`TUT_*`，无扩展名）。
  - 全部剧本预编译入 `library/stories/` 与 `seed/catalog.json.gz`（约 0.05 MB，121 个文件）。
- **语音 / BGM**：`assets/3sound/eft/cv/TUT_*`（剧情/领主），`assets/3sound/bg/snd0..8.mp3`。
- **模型清单**：`default.res.json` 中 `assets/1bones/role1/<model>_ske.json`（同路径 `_tex.json` + `_tex.png`），共 103 个可播放模型（100 皮 + 3 领主）；`role1` 优先去重。

## 3. 后端接口与存储

- `POST /games/interx/api/collect`：`scope` 支持 `all / portraits / motions / cg / stories / voices`（`ui/story-ui/catalog` 映射为 `all`），参数 `{id}` / `{ids}`；返回 `202`，后台并发 3 拉取，状态写 `state/collect-status.json`，`GET /api/status` 查询；`pack.lock` 检活标记 `interrupted`。
- `POST /games/interx/api/discover`：重新拉取 `default.res.json` + `data1~4.zip`，重编译目录/剧本并更新本地。
- `GET /games/interx/api/media-resolve?k=...&u=...`：
  - `k=image`：`u` 为 `asset-map.images` 的 key（如 `0img/203/203_1_bg200.jpg`）或本地 `media/img/...` 路径；从 CDN 下载到 `library/media/img/<key>`。
  - `k=audio`：`u` 为音频 key（无扩展名，如 `TUT_Guide_Dime02_001` / `snd0`）或 `media/audio/...`；落盘 `<key>.mp3`。
  - `k=video`：`u` 为 `hls:<name>` 或 `media/video/...`；调用 `downloadHls` 克隆解密转封装为 MP4，落盘 `media/video/<name>.mp4`。
  - `k=model`：`u` 为模型名（如 `dongzhuo_l`）；并行下载 `ske.json` / `tex.json` / `tex.png` 到 `library/media/model/<model>/`，返回 `{ske, atlas, pages, armature, animations}`。
  - 响应为 JSON `{kind, file, url:'library/…', ...}`（视频/图片/音频是二进制在 `library/` 下经宿主静态服务返回）。
- 种子恢复：`index.ts` 的 `restoreSeed` 在全新 dataRoot 首次访问时解压 `seed/catalog.json.gz` 的 `metadata/catalog.json`、`metadata/asset-map.json`、`library/index.json`、`library/stories/*.json`（不包含媒体二进制，首次查看/播放自动按需从 CDN 拉取）。

## 4. 前端 Viewer（`viewer/`）

- `entry.ts`：注册 `CharacterVault.register('interx', {...profile, Player, createStoryPlayer})`，`installViewerEnhancements('/games/interx/library/', '/games/interx/api/')`。
- `profile.ts`：5 档稀有度（`cai/hong/cheng/zi/lan`）；`isStoryFirstOverview('main')` 使 `main` 默认进入 `stories` 页签；`features` 开启 `presentation/portraits/cg/staticCg/voices/stories/motions/dynamicCg/dynamicFilter/rarity/discovery`。
- `dragonbones.ts`（`Player`）：
  - 动态立绘 / 互动场景：通过 `acquireModelAsset`（`resolveMediaUrl('model', ref)` → fetch JSON ske/tex/png → `PixiFactory`）创建 DragonBones 舞台；`daiji` 循环动作，`computeSceneAnimation` 对无 `effect` 动作的模型回退到 `daiji` + 8 秒 watchdog 轮换台词；字幕/语音/上句/下句/触摸/连播控制。
  - 视频模式：`kind:'video'` 渲染原生 `<video>`，封面 + `▶ 播放视频` 按钮，自动按需 `resolveMediaUrl('video', key)` 拉取并播放；`data-testid="sc-video-play"`。
  - BGM 下拉已改为 `snd0..snd8`。
- `story-player.ts`：BGM 表 `snd0..snd8`、默认 `data.bgm='snd0'`、默认 `assetRoot='/games/interx/library/'`；模型优先动作 `daiji`；支持 `name/text/model/voice/bgm`，逐句点击/自动播放/语音自动拉取。
- `character-view.ts`：图片/音频 404 时自动 `media-resolve` 重试并带 `?ix=` 防循环；motion 按钮 label/title 标注「夜伽回想 / 夜伽互动」。
- `styles.css`：复用 `.sc-*` 样式并追加竖屏（9:16）舞台覆盖（`.sc-story-stage` 宽 `min(430px, 76dvh*0.5625)`、`aspect-ratio: 9/16`）。

## 5. 验证记录

- `npx tsc --noEmit`：0 错误。
- `node --import tsx --test tests/interx.test.ts`：6/6 通过（种子完整性、profile 契约、`compileCatalog` 小样本、API 校验、ZIP、真实 CDN 表拉取）。
- E2E：见 `parsed-data/interx/state/e2e-result.json`（全新空 dataRoot 种子恢复 → 静态/动态立绘、夜伽互动场景、夜伽回想视频 HLS 下载播放、StoryPlayer 模型/背景/语音、`/api/collect` 批量、语音试听、0 JS 异常 / 0 console.error）。

## 6. 已知限制

- 视频首次播放需等待 HLS 全量下载 + ffmpeg 转封装（约 15–30 秒/个，1080p 约 20 MB）。
- 模型只有单个 `daiji` 待机动作，互动场景通过字幕轮换而非多套动作演出。
- 遭遇剧情按 `npc_pic` 能否映射到英雄模型归属，未匹配的保留在 `main`。
- 服务器若需避免依赖本机 SOCKS5，可设置 `INTERX_SOCKS5=''` 强制直连（直连可用但较慢）。
