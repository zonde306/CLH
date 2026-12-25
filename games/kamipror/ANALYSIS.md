# 神姫PROJECT R（kamipror）适配分析

游戏入口：`https://play.games.dmm.co.jp/game/kamipror`
实际游戏运行域：`https://r.kamihimeproject.net`（内嵌 `game_frame` iframe）
引擎：Cocos2d-x JSB（自研 KH 框架，`window.kh`）+ KSD（Harem 2.0 动态演出，Spine 4.2）。

## 1. 鉴权、IP 与加密结论

| 项目 | 结论 |
| --- | --- |
| 静态资源 CDN | `https://static-r.kamihimeproject.net/scenarios/...` |
| CDN 鉴权 | **无需任何鉴权**（无 Cookie / 无 token / 无签名参数），GET/HEAD 均匿名 200 |
| CDN IP 限制 | **无地域 IP 限制**，国内直连可用（服务端 `fetchResource` 亦可正常拉取） |
| API（目录/剧集列表） | `https://r.kamihimeproject.net/v1/...`，需要请求头 `X-KH-Session: <sessionId>` 和 `KH-client-type: pc` |
| 会话获取 | 游戏 iframe Console 执行 `src/session.ts` 中 `CONSOLE_SNIPPET`：优先 `kh.createInstance('gameSession').getSessionId()`，失败则 hook XHR/fetch 拦截 `X-KH-Session`（sessionId 为 Laravel 加密 Cookie 的 base64 串，`eyJ` 开头、约 288 字符） |
| **未解锁剧本可拉取性** | **可以全量拉取未解锁剧情**。`/episodes/{n}_main` 返回主线各集完整 `scenarios`（`scenario_id` + `resource_directory`）；`/gacha/harem_episodes/characters` 及 `/gacha/harem_episodes/characters/{cid}` 返回角色剧集与 H 场景锚点。拿到 `resource_directory`（记为 `R`）后，计算 `dir6 = R.slice(-6,-3) + '/' + R.slice(-3) + '/' + R`，所有剧本、立绘、背景、语音、BGM、H 场景文件均直接从匿名静态 CDN 下载，**服务端不校验玩家个人是否解锁该剧本**（仅拉目录/剧集列表 API 需要有效会话） |
| 资源加密 | `.ks` 剧本为**明文 UTF-8 文本**（TyranoScript 风格标签脚本）；立绘/背景/CG 为明文 PNG/JPG；语音/BGM 为明文 MP3/OGG；Harem 2.0 容器 `gameData.ksd` 为**自定义二进制结构（非密码学加密，静态格式密钥异或解混淆，见 `src/ksd-key.ts`）**，内嵌 Spine 4.2 `skeleton.json` + `.atlas` + `.ctex`（KTX2 封装的 Basis Universal 纹理，使用开源 `libktx_read.js` WASM 转码为 RGBA32 PNG，无自定义密码学加密） |

## 2. 目录同步与本地缓存

- **内置种子**：`seed/catalog.json.gz`（约 10.9 MB，解压约 65.7 MB，低于宿主 128 MB 解压上限）。
  - 内置 **1158 个角色/合集条目**（`main` 主线合集 + 神姫 `c{id}` + 幻獣 `u{id}`）与 **4964 篇剧本入口**：
    - 3240 篇完整 `.ks` 剧本已编译内联进种子（打开即读，无需任何会话与网络）。
    - 1724 篇 H 场景指针（`kind: 'harem'`），首次打开或下载时通过 `media-resolve?k=harem` 实时解析并落盘缓存。
- **会话同步目录（`/api/discover`）**：
  - 像 artwhirl_r 一样在「拉取新角色 / 更新目录」对话框粘贴会话参数（或控制台代码提取），服务端先请求 `GET /v1/characters/1` 校验会话有效性（401/419 拒绝），再后台执行 `fetchFullCatalog`。
  - 目录元数据缓存到 `metadata/discovery-cache/`（角色档案、剧集响应、剧本元数据），聚合目录写入 `metadata/catalog.json`，同时编译 `.ks` 到 `library/stories/*.json`（其中 `writeStories` 全量落盘），最后 `extractLibrary` 刷新 `library/index.json`。已实测一次全量同步约 3 分钟、1158 角色 / 4964 剧本、`state: ready`。
  - 本地目录缓存：`metadata/catalog.json` + `library/index.json` + `library/stories/*.json` + `metadata/asset-map.json`（CDN URL → 本地 `media/files/<hash>` 映射）+ `metadata/collect-manifest.json`（每角色收集到的立绘/CG/语音 URL 清单）。

## 3. 剧本与媒体格式

### 3.1 `.ks` 普通剧情（主线 / 神姫 / 幻獣角色剧情）
- 路径：`${STATIC_SCEN}/${dir6}/scenario/first.ks`（`STATIC_SCEN = https://static-r.kamihimeproject.net/scenarios`）。
- 编译器 `src/ks.ts`（`compileKs`）把标签流切分为帧 `{ name, text, bg, bgm, voice, imgs, quake, bgColor }`，URL 池 `urls`/`audio`：
  - 立绘：`fgimage/<stem>_h-<hash>.png`（`_h` 为高清差分后缀，插在扩展名前）。
  - 背景：`bgimage/<stem>_pc_h-<hash>.png|.jpg`（`_pc_h` 后缀）。
  - BGM：`bgm/<storage>`；语音/音效：`${STATIC_SCEN}/${dir6}/sound/<storage>`。
  - 角色名映射：神姫角色别名 `kh` 名 → 显示名（`#satan` → `サタン` 等）。
- 未完整编译的种子条目（`kind: 'ksref'`）通过 `media-resolve?k=ks&u=<dir6>&s=<storyId>` 自动补编译并落盘。

### 3.2 H 场景（`kind: 'harem'`）
URL `${STATIC_SCEN}/${dir6}/gameData.ksd` 先试 Harem 2.0 KSD，404 或小文件回退 `${STATIC_SCEN}/${dir6}/scenario.json` 经典胶片：

- **KSD（动态 Spine CG，`mode: 'ksd'`）**：`src/ksd.ts` `buildKsdBundle` 解包：
  - 产出 `bundle.json`：`spines`（每个 assetId 对应 `skeleton.json` / `skeleton.atlas`）、`visualProps`（`position:[x,y]` 960×640 Y-up、`scale`、`color`、`zIndex` 等）、`steps`（台词 `name`/`text`、本地语音 `voice`、BGM `bgm`、`spines:[{assetId,vpId,anim:{transitionAnimIndex,loopAnimIndex,transitionLock}}]`）以及内嵌 `audio/*.ogg`。
  - Spine 版本 **4.2**（实测 4.2.43）。动画列表中偶数 `loopAnimIndex` 对应循环动作（`'a','b','c'…`），奇数 `transitionAnimIndex` 对应过渡动作（`'a_to_b'…`）；切换时 `setAnimation(trans, false)` + `addAnimation(loop, true)`，同一动画签名不重启动画以连续播放。
  - 纹理 `.ctex`（KTX2，vkFormat=0 Basis UASTC）通过 `src/ktx2.ts` 的 `libktx_read.js`（`createRequire` 提供 CJS `require`）`transcodeBasis(RGBA32)` + `sharp` 转 PNG，作为 Spine 图集页（`page_0.png` 等）。
  - 播放器 `viewer/story-player.ts` 用 Pixi 7（`@pixi/unsafe-eval` 避免 CSP 问题）+ `@esotericsoftware/spine-pixi-v7`（4.2.120）渲染多实例 Spine；坐标映射 `x = vp.position[0]`、`y = 640 - vp.position[1]`（`Spine` 库内部 `Skeleton.yDown = true`）。
- **经典胶片（`mode: 'film'`）**：`scenario.json` 去尾随逗号/尾注后得到镜头数组，每个镜头含 `film`（帧图文件名数组）、`fps`、`loop`、`stay`、`bgm` 和 `talk`（多句台词共享同一组胶片帧）。播放器按 `fps` 轮播 `<img>` 帧图并播放语音与 BGM。

## 4. 播放器与收藏库功能

- `viewer/story-player.ts`（`KamiprorStoryPlayer`）：
  - `.ks`：DOM 背景图、多立绘槽位（1–4+ 人位置排布）与差分切换、立绘表情/退场、背景色、画面抖动、台词文本、语音播放（带重播按钮）与 BGM 播放（带 BGM 状态提示）、上一句/下一句/从头/自动/回看/跳句/隐藏文本（全屏与关闭由宿主 `StoryControls` 提供）。
  - H 场景 KSD：Pixi 画布实时播放 Spine 4.2 动态 CG，按剧情步切换镜头与动作，播放语音与 BGM。
  - H 场景经典胶片：帧序列动态 CG + 台词 + 语音 + BGM。
  - 未下载资源优先请求本地 `media-resolve` 缓存到 `library/media/files/` 后播放，失败回退直接连 CDN（匿名可用）。
- `collectResources`（`src/collect.ts`）支持 `all / portraits / cg / stories / voices` 范围与单个/批量（`ids` 或队列逐条）收集：下载立绘差分 PNG、背景/CG JPG/PNG、语音 MP3/OGG 和 H 场景媒体（KSD 内嵌 OGG 语音直接登记到本地清单），由 `extractLibrary` 生成角色立绘/CG/语音试听列表、角色卡头像与 `collected` 标记。立绘头像与缩略图均为本地文件，不依赖外部防盗链。

## 5. 验证情况

- `npx tsc --noEmit` 通过；`npm test` 44/44 通过（含 `tests/kamipror.test.ts` 6 个用例）。
- 浏览器（CDP 连接 Chrome）实测：
  - `/games/kamipror/` 初始化种子显示 1158 角色；主线与神姫 `.ks` 剧情打开即播，立绘与背景图本地加载成功（`naturalWidth` 正常）、台词与立绘差分切换正常、BGM 与语音按钮正常。
  - H 场景经典胶片（サタン「美味しい食事の正体」）帧图轮播与语音正常。
  - H 场景 KSD 动态 CG（`c5485`「成長した身体で」）实时从 CDN 下载 `.ksd`/`.ctex` 并解码，Pixi WebGL 画布渲染非黑像素占比约 83%，切句动作切换正常。
  - 单个角色「全部资源」收集 166 个媒体文件 0 失败，立绘/CG/语音页正常展示与计数。
  - `/api/discover` 使用会话参数实测全量同步成功（`state: ready`）。

## 后续修复记录（2026-12-25 播放器与提取代码审查）

1. **经典胶片 CG（scenario.json）修复**：
   - 原因：`_b/_c1/_c2/_c3` 图片是 `640×14400` 的 16 帧竖条胶片，旧播放器用 `<img>` 整图塞入导致压成窄条；且 `loop` 判定写反（只有 `entry.repeat` 存在才更新，静态/普通循环段默认被算成不循环或反之）；高潮段 `repeat:false`（引擎默认 `repeat:true`）要求停在最后一帧。
   - 修复：`src/film.ts` 提供 `planFilmSlices`（按 `w*900/640` 高度切分竖条）与 `loop: currentLoop`（`repeat` 存在时才覆盖，默认 true）。`viewer/story-player.ts` 用 `<canvas class="kp-film-canvas">` 2D 按帧绘制单切片，`filmPlaylist` 连续循环播放，`loop:false` 播到最后一帧停止 timer。相同画面切台词不重播重启（保持 `filmPlaylistSig` 复用，但修复了 timer 未重启的边界问题 `scheduleFilmTimer`）。
   - 兼容旧缓存：`src/harem.ts` 的 `HaremDescriptor` 增加 `filmFormat: 2`，旧版 film `manifest.json`/`descriptor.json` 自动用 `scenario.json` 重建（不重跑 KSD 转码）。
2. **开场黑屏修复**：
   - 经典胶片前几句 `black.jpg` 过渡：改用第一段非黑 CG（`firstUsableFilmUrls`）加 30% 暗纱垫底，台词推进到非黑帧即切回全亮。
   - `.ks` 剧本少数首句背景缺失/纯黑：用 `firstUsableBgUrl` / `firstRealBgFrameIndex`（`src/ks.ts`）找到的首个真实背景半透明垫底。
3. **Console 提取 Token 片段修复（不弹窗、不刷屏 console、自动复制）**：
   - 真实 Chrome 验证 DMM 游戏 iframe 层级为 `top (play.games.dmm.co.jp)` → `game_frame (osapi.games.dmm.com)` → `app.html (r.kamihimeproject.net)`。
   - `game_frame` 上的 `window.kh` 只有 `kh.Session.getSessionId()`（**不是** `kh.createInstance('gameSession')`！）；旧代码只找后者导致卡在"已找到 kh 但读不到 sessionId"。新 `readKhSid` 依次尝试 `kh.Session.getSessionId()`、`kh.createInstance('gameSession').getSessionId()`、`kh.gameSession.getSessionId()`、`kh.env.sessionId`，且 `eachKh` 遍历所有同源可达框架。
   - 在 `game_frame` 与 `app.html` 两个上下文实测都能提取 token 并返回 HTTP 200（`X-KH-Session` 请求头调 `/v1/characters/1` 验证通过）；在 `top` 上下文立即弹出橙色/黄色切换指引框（切到 `game_frame` 或 `app.html` 任选其一）。
   - 全程无 `alert`/`prompt`/`console.log`，Token 自动复制到剪贴板（`execCommand('copy')` + DevTools `copy()` + `navigator.clipboard.writeText` 三重）。
