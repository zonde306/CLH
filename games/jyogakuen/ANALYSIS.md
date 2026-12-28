# jyogakuen（巨乳学園〜おっぱい狩り〜）适配说明

> 调查与适配日期：2026-12-28。适配包含离线剧本种子、按需资源下载、凭据会话目录同步、复制控制台代码拉取流程、角色立绘/CG/语音展示与剧情播放器（立绘表情差分、背景、动态 CG 序列帧、语音、BGM、逆ナン选项分支）。

## 1. 鉴权与网络结论

| 项目 | 是否需要登录/会话 | 是否限 IP | 是否加密 |
| --- | --- | --- | --- |
| **剧本 JSON**（`story/p/<scriptId>.json`） | **不需要**（匿名可下，未解锁/主线/活动/逆ナン/H 全可拉） | 不限制日本 IP（需带 `Referer` 与 UA，直连偶发重置，建议走代理） | 不加密，纯 JSON |
| **立绘/背景/CG/动态 CG 帧表/语音/BGM/SE** | **不需要**（匿名公开） | 同上 | 不加密（PNG/JPG/MP3） |
| **角色/卡牌/回想目录 API**（`https://koi-server-master.tencross.site/`） | **需要** 已登录会话 `userId` + `token` | 建议代理 | `application/x-www-form-urlencoded` POST 表单，响应明文 JSON |

- 静态 CDN 基址：`https://koi-server-master.tencross.site/master/`。资源路径映射（`src/source.ts` `resourceUrl`）：
  - `bg/<x>` → `html5/img/p/story_bg/<x>`
  - `chara/<id>.png` → `html5/swf/p/chara/m/<id>.png`
  - `clothes/<x>` → `html5/img/p/clothes/m/<x>`
  - `item/<x>` → `html5/img/p/story_item/<x>`
  - `movie/<base>.jpg` → `html5/img/p/movie/<base>.jpg`
  - `bgm/<x>` → `music/p/bgm/<x>`；`se/<x>` → `music/p/se/<x>`
  - `voice/chara/<x>` → `music/p/voice/chara/<x>`；`voice/card/<x>` → `music/p/voice/card/<x>`
  - `card/<size>/<id>.jpg` → `img/p/card/<size>/<id>.jpg`；`scene/<x>` → `img/p/scene/<x>`
  - 剧本 `scriptUrl` → `story/p/<scriptId>.json`
- CDN 对裸请求返回 403，`src/source.ts` 的 `wrapAssetFetch` 统一补 `Referer: https://koi-server-master.tencross.site/master/`、`Origin` 与浏览器 UA，并支持 `HTTPS_PROXY`（`app/public-fetch.ts` 支持 SOCKS5/HTTP 代理与 Fake-IP 校验）。实测无代理时下载大文件易 `ECONNRESET`/极慢，使用本地代理后稳定。
- 个别占位资源 `chara/c_AB.png`（逆ナン剧本中「幕ノ内 桜子」）在 CDN 上为 404，官方亦无此立绘，播放器静默跳过该占位角色。

## 2. 会话参数与复制控制台代码流程

游戏 API 鉴权字段为表单里的 `userId` 与 `token`。内嵌游戏页面在跨源 OOPIF iframe `https://osapi.games.dmm.com/gadgets/ifr` 中（DevTools Console 上下文下拉框显示为 **`game_frame (ifr)`**，标有 `osapi.games.dmm.com`）。

- `games/jyogakuen/viewer/profile.ts` 配置了 `discoverySession`（按钮文案、`siteUrl` 直达游戏页链接 + `CONSOLE_SNIPPET` + 操作帮助），拉取对话框提供输入框粘贴 `{"userId":...,"token":...}`。
- `CONSOLE_SNIPPET`（`src/session.ts`）须在已登录游戏页的 `game_frame (ifr)` 上下文执行：
  1. 优先从内存对象（`window` 上的会话/请求配置，含 `login_token`/`token`/`userId`/`user_id`）直读凭证；
  2. 找不到时临时挂钩 `XMLHttpRequest.prototype.open/send` 与 `window.fetch`，30 秒内捕获发往 `koi-server-master.tencross.site` 请求（URL query 或 body）里的 `user_id`/`userId` 与 `login_token`/`token`；
  3. 获取后立即还原原生网络函数并自动尝试复制（`clipboard.writeText`、`window.copy`/DevTools `copy`），同时在游戏画面上方渲染置顶提示框（`#__jyogakuen_session_box`，含参数文本框、「点此复制参数」按钮与「关闭提示」按钮）并输出 `[jyogakuen]` 前缀日志。**Chrome 会拦截跨源 iframe 的 `prompt()`/`alert()`，故 iframe 内不使用弹窗；若在顶层 `top` 上下文误执行则 `alert` 提示切换上下文与正确网址。**代码只在本地浏览器读取参数，不向任何第三方地址发送数据。
- `parseSessionInput`（后端 `src/session.ts`）宽容解析粘贴内容：JSON 对象/字符串、`userId=...&token=...` 表单串、混贴文本均可；非法时返回中文 400 提示。
- `POST /api/discover` 使用会话参数调用目录 API 更新角色/卡牌/主线/活动/逆ナン/回想目录并预缓存剧本 JSON；`POST /api/collect` 拉取媒体本身**不需要**会话（媒体与剧本匿名公开），若传 `refreshCatalog: true` 和会话参数会先刷新目录再下载。

## 3. 目录、角色卡与资源范围

- 内置种子 `seed/catalog.json.gz`（gzip 约 8.0MB，未压缩 46.8MB，内含 `metadata/catalog.json`、`library/index.json` 与 **2043 篇完整剧本 JSON**，共 2477 个文件）首次启动自动解压到 `parsed-data/jyogakuen/library/`。
- 图鉴共 **66 张角色卡**：63 个角色（`kind: 'chara'`，10 名启用角色 Id 1001..1010 + 其他角色/变体）+ 3 张合集卡（`group-main` 主线、`group-event` 活动、`group-cards` 卡牌）。目录包含 **2263 张卡牌**（含卡牌详情名称/稀有度/语音标记）与 **3027 条动态 CG 元数据**（`frame`/`fps`/`loop`）。
- 资源范围（`scopes`）：
  - `all` 全部资源：立绘、卡牌 CG 与场景预览、卡牌语音与剧情语音、角色相关全部剧本素材。
  - `portraits` 立绘：`chara/<sprite>.png`（720×720 分区图集，`src/extract.ts` 用 sharp 合成默认表情立绘 `library/portraits/<id>.jpg` 900×720 与头像 `library/icons/<id>.jpg`）。
  - `cg` 卡牌与 CG：角色全部卡牌 `card/xxl/<cardId>.jpg` + 角色相关剧本的 H 场景预览 `scene/s/*.jpg`。
  - `voices` 语音：卡牌语音 `voice/card/1_<cardId>.mp3` + 角色相关剧本的剧情语音。
  - `stories` 剧情素材：角色相关剧本全量资源（背景、立绘、服装、道具、动态 CG 帧表、语音、BGM、SE、`movie/movie.json`）。

## 4. 剧本格式与播放器实现要点

### 4.1 剧本 JSON 动作格式（`src/script-utils.ts`）

剧本为动作对象数组（每项只有一个动作键，如 `{"bg":{...}}`、`{"text":{...}}`、`{"wait":-2}`）：

- `bg`：`{type: null|'f'|'q', src}`。`q` 瞬切不等待；其余 800ms 淡入后等待点击（`bgb.jpg`/`wh.jpg`/`plo0.jpg` 除外），与官方 `bgActionComplete` 一致。
- `bgm`：`{src, action}`；同曲续播，空 `src` + `action:'finish'` 停止。
- `text`：`{name, color, serif, type?}`。`name: null` 清空说话人；`color` 为 0..10 颜色索引（`#3c3c3c`、`#0076ef`、`#ef33b9` …）；`type:'nvl'` 追加到全屏文本层；`{n1}`→「オーナー」、`{s1}`→空（玩家名替换）。
- `wait`：`-2` 等点击后清空文本/名字/NVL；`-1` 等点击不清空；`0` 立即清空文本继续；`>0` 延迟后继续不清空。
- `char`：`{src, eye, lip, align?, fashion?, action?}`。`action:'finish'` 清空全部立绘；`fashion` 有值显示服装层并隐藏素体，否则隐藏服装；`eye`/`lip` 为 0-based（内部 +1）。立绘为 720×720 分区图集：身体 `bgpos (0,0)`、眼/口/服装覆盖层按官方 `Character` 类坐标与帧序列定位，眨眼按官方 38 帧序列（睁眼 29 帧 + 眨眼 9 帧 `[2,3,3,2,1,2,3,2,1]`，12fps，约 2.4 秒眨一次），静态眼 `(n-2)` 行列映射。
- `vo`：`{src}`（`.mp3` 忽略）；`se`：`{src}`。
- `movie`：`{src:'xxx.swf', action?:'loop'|'finish'}`，非阻塞启动；播放 `movie/<base>.jpg` 帧表（940×700 单格，5 列×6 行，帧数/fps/loop 来自 `movie.json`）；进入剧本时预加载首个动态 CG 帧表，播放当前段时预加载下一段以消除加载延迟；`finish` 清空恢复背景。
- `item`：`{src}` 显示覆盖道具 / `{action:'finish'}` 隐藏。
- `effect`：`{action, target:[]}` 支持 `bow`/`swing`/`jump`/`vibe`/`blink`/`blink2`/`slideinL`/`slideinR`/`slideoutL`/`slideoutR`/`tilt`（CSS 动画）。
- `select`：`[{answer, next}]` 选项分支（逆ナン）；主剧本 `end` 后由目录元数据 `select` 自动加载 `nampa_select_<hid>_<step>` 选项脚本，选择后加载对应分支脚本（`nampa_<hid>_<step>_<n>`）。
- `end`：结束当前脚本。

### 4.2 播放器（`viewer/story-player.ts`）

- 940×720 舞台自适应缩放（`fitStage`）；层结构：背景（淡入叠图）+ 动态 CG `<canvas>` + 道具 + 立绘层（身体/服装/口/眼/覆盖层）+ 缺失提示 + BGM 标记 + 对话框/NVL/选项/结束层。
- 支持：点击画面/空格/Enter 推进、上一句（快速重放至前一页并保留选择历史）、下一句、从头播放、自动播放（语音播完后 700ms 或 1000ms 翻页）、快进（60ms）、回看面板、隐藏文本、语音重播、`{n1}`/`{s1}` 替换、动态 CG 序列帧定时绘制（`requestAnimationFrame`/`setInterval` 按 fps，loop 循环/非 loop 停尾帧）、BGM 循环与同曲续播、SE 单次播放。
- 通过 `window.__jyogakuenDebug.currentStoryPlayer()` 暴露当前播放器供 E2E 检查。

### 4.3 动态 CG 在剧本中的位置（[デート]ナナＨ）

- `[デート]ナナＨ`（`album/evo_23140013`，345 个动作 / 约 140 句）：第 14 句起背景为静态 H CG `mini_event001_nana_h2.jpg`；第 57 句（action 112）切到动态 CG `mini_event001_1A.swf`，随后 1B→1C→1D→1E→1C 持续播放到倒数第 6 句，最后切回 `sora_yoru.jpg`/`bgb.jpg`。即动态 CG 是中途才出现，并非最后一句才有。
- 相邻的 `[デート]ナナ`（非 H，604 个动作）动态 CG 从 action 432（约 72% 处）才开始。

### 4.4 语音、BGM 与 SE 路径

- 卡牌语音：`res/voice/card/1_<cardId>.mp3`；剧情语音：`res/voice/chara/<file>.mp3`；BGM：`res/bgm/<name>.mp3`；SE：`res/se/<name>.mp3`；场景预览：`res/scene/s/<id>.jpg`。

## 5. 文件结构与维护命令

- `game.json` / `src/index.ts`：CLH 模块注册与路由（`/api/collect`、`/api/status`、`/api/discover`）。
- `src/source.ts`：URL 常量与路径映射、HTTP 请求包装（Referer/UA/代理/重试）、安全落盘与 JSON 写入。
- `src/session.ts`：会话参数解析 + 浏览器 Console 提取脚本 `CONSOLE_SNIPPET`。
- `src/catalog.ts` / `src/collect.ts`：API 目录聚合与增量更新、按 scope 并发下载与进度上报。
- `src/extract.ts` / `src/script-utils.ts`：本地资源扫描、立绘合成与头像生成、`library/index.json` 生成、纯函数路径与状态解析（前后端共用）。
- `viewer/profile.ts` / `viewer/entry.ts` / `viewer/story-player.ts` / `viewer/styles.css`：图鉴配置、路由与播放器。
- `tools/build-seed.ts`：
  - 全量重建（需会话）：`node --import tsx games/jyogakuen/tools/build-seed.ts --user-id <UID> --token <TOKEN>`。
  - 仅用本地已有缓存重新打包种子（无需会话）：`node --import tsx games/jyogakuen/tools/build-seed.ts --from-local`（索引在干净临时目录生成，不混入本地下载的媒体引用）。
- 构建前端：`node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; buildViewer({ shell: false, ids: ['jyogakuen'] })"`。
- E2E 测试媒体准备：`node --import tsx games/jyogakuen/tools/e2e-prepare.ts`（可用 `HTTPS_PROXY=socks5://127.0.0.1:1080` 加速），下载测试角色 1001 的立绘、2 张卡牌、卡牌语音与 2 篇测试剧情素材并生成索引。
- E2E 截图测试：`node --import tsx games/jyogakuen/tools/e2e.mjs`（CDP Chrome，截图输出到 `parsed-data/jyogakuen-e2e-shots/`，当前 22/22 通过，含眨眼频率回归检查、动态 CG 鉴赏列表/画布播放/放大弹窗检查）。
- 单元测试：`node --import tsx --test tests/jyogakuen.test.ts`（9 项通过）。

## 动态 CG 鉴赏

- 角色页在「CG 鉴赏」下方显示「动态 CG 鉴赏」区（`features.motions: true, features.dynamicCg: true`），列出该角色相关剧本引用的已下载动态 CG 序列帧（`res/movie/*.jpg`），支持内嵌预览与「放大鉴赏」弹窗。
- 播放器 `games/jyogakuen/viewer/motion-player.ts`（`JyogakuenMotionPlayer`）用 canvas 按 5×6 切分 4700×4200 帧表（单格 940×700），按 `movie.json` 的 `frame/fps/loop` 播放，非循环停在末帧。
- 「下载动态 CG」对应 `scope: 'motions'`：读取角色剧本引用的 `movie/*.jpg` 与 `movie.json`，随后 `extractLibrary` 生成角色 `motions` 列表与 `hasDynamicCg` 标记。
