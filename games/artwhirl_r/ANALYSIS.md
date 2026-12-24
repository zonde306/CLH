# artwhirl_r（アートワール魔法学園の乙女たち R）适配说明

> 调查与适配日期：2026-12-24。适配包含离线剧本种子、按需资源下载、凭据会话目录同步、复制控制台代码拉取流程、角色立绘/CG/语音展示与剧情播放器。

## 1. 鉴权与网络结论

| 项目 | 是否需要登录/会话 | 是否限 IP | 是否加密 |
| --- | --- | --- | --- |
| **剧本 JSON**（`res/script/<scriptId>.json`） | **不需要**（匿名可下） | 不限日本 IP（中国直连亦可） | 不加密，纯 JSON（需带 `Referer: https://front-master.tencross.site/` 与浏览器 UA） |
| **立绘/背景/CG/H 序列帧/语音/BGM 等媒体**（`res/...`） | **不需要** | 同上 | 不加密（PNG/JPG/MP3） |
| **目录与角色列表 API**（`https://server-master-pc-r.tencross.site/`） | **需要** `owner_user_id` + `owner_user_token` | 建议代理 | 请求为 `application/x-www-form-urlencoded` POST 表单，响应明文 JSON |

- CDN 静态基址：`https://front-master.tencross.site/`，剧本 URL 为 `res/script/<scriptId>.json`（如 `MAHO/1`、`mt/...`），落盘到本地 `library/stories/<hash>.json`。
- CDN 拒绝裸 Python UA 或不带 Referer 的部分请求，因此 `src/source.ts` 的 `wrapAssetFetch` 统一注入 `Referer: https://front-master.tencross.site/` 与常见浏览器 UA，支持 `HTTPS_PROXY` 等代理环境变量（由 `app/public-fetch.ts` 处理 CONNECT/SOCKS）。
- 部分 R 版差分资源有 `_r` 后缀变体，下载器会自动回退尝试。

## 2. 为什么拉取新角色需要会话参数，以及复制代码流程

游戏 API 鉴权字段为表单里的 `owner_user_id`（数字）与 `owner_user_token`（32 位十六进制）。内嵌游戏页面在跨源 OOPIF iframe `https://osapi.games.dmm.com/gadgets/ifr` 中（DevTools Console 上下文下拉框里显示为 **`game_frame (ifr)`**，标有 `osapi.games.dmm.com`）。凭证存于该 iframe 的 `window.document.eventParam.options.exConnector.user`（`ownerUserId` / `ownerUserToken`）。

- `games/artwhirl_r/viewer/profile.ts` 配置了 `discoverySession`（按钮文案、`siteUrl` 直达游戏页链接 + `CONSOLE_SNIPPET` + 操作帮助），并在拉取对话框提供输入框让用户粘贴 `{"userId":...,"token":...}`。
- `CONSOLE_SNIPPET`（`src/session.ts`）必须在已登录游戏页的 `game_frame (ifr)` 上下文执行：
  1. 优先从 `window.document.eventParam.options.exConnector.user`（兼容 `window.eventParam`/`window.exConnector`）直读凭证，其次扫描 `Phaser.GAMES` 状态树；
  2. 找不到时临时挂钩 `XMLHttpRequest.prototype.open/send` 与 `window.fetch`，30 秒内捕获发往 `tencross.site` 请求（URL query 或 body）里的 `owner_user_id` / `owner_user_token`；
  3. 获取后立即调用 `restore()` 还原原生网络函数并自动尝试复制（`clipboard.writeText`、`window.copy` / DevTools `copy`），同时在游戏画面上方渲染置顶提示框（`#__artwhirl_session_box`，含参数文本框、「点此复制参数」按钮与「关闭提示」按钮）并输出 `[artwhirl_r]` 前缀日志。**注意 Chrome 会拦截跨源 iframe 的 `prompt()`/`alert()`，故 iframe 内不使用弹窗；若在顶层 `top` 上下文误执行则 `alert` 提示切换上下文与正确网址。**代码只在本地浏览器读取参数，不向任何第三方地址发送数据。
- `parseSessionInput`（后端 `src/session.ts`）宽容解析用户粘贴内容：JSON 对象/字符串、`owner_user_id=...&owner_user_token=...` 表单串、`userId: xxx, token: xxx` 混贴文本均可；非法时返回中文 400 提示。
- `POST /api/discover`（`src/index.ts`）使用会话参数调用列表接口更新目录（可带 `ids` 限定预缓存剧本）；`POST /api/collect` 拉取角色媒体本身**不需要**会话（剧本与媒体全匿名公开），若传 `refreshCatalog: true` 和 `sessionJson` 会先刷新目录再下载。
- `app/viewer/app-source.ts` 为所有带 `discoverySession` 的游戏提供「复制控制台代码」按钮（带 800ms 超时的 `clipboard` → `execCommand` 回退与手动复制展开区）及代码/帮助展示。

## 3. 目录、角色卡与资源范围

- 内置种子 `seed/catalog.json.gz`（gzip 约 16.3MB，内含 `metadata/catalog.json`、`library/index.json` 与 **3535 篇完整剧本 JSON**）首次启动自动解压到 `parsed-data/artwhirl_r/library/`。
- 图鉴共 **82 张角色卡**：79 个角色（`kind: 'chara'`，含 `outfits` 服装多版本）+ 3 张合集卡（`group-main` 主线、`group-event` 活动/支线、`group-ruins` 遗迹/地下城）。角色剧本（含归属到该角色的 H 场景、图鉴小故事）关联到角色页「剧情」标签；主线/纯活动归到合集卡，避免主线剧情挤在个人页中（有联动/共演时角色页也能看到）。
- 资源范围（`scopes`）：
  - `all` 全部资源：立绘各服装部件与图集 + 该角色所有剧本的立绘/CG/背景/H 序列帧/语音/BGM + 角色图鉴语音汇总。
  - `portraits` 立绘：服装立绘 `bodyXX.png`、表情图集 `atlas.png`/`atlas.json`/`layout.json` 与战斗立绘 `cutin.png`。
  - `cg` CG：该角色剧本引用的静态 CG/背景与 H 场景封面静态图 `0.jpg`。
  - `stories` 剧情素材：角色相关剧本全量资源（立绘、图集、背景、H 帧图、语音、BGM），用于完整离线播放。

## 4. 立绘合成与播放器实现要点

### 4.1 立绘分层坐标（已通过像素皮肤色 92.1% 反算验证）

资源目录 `res/chara/<CHARA_RES_ID>/` 下有：
- `body00.png` 等素体（**无五官**，因此图鉴只展示后端用 sharp 合成好的立绘，不展示素体）；
- `atlas.png` + `atlas.json`（TextPacker JSON Array `frames`，含 `b*` 眉毛、`e*` 眼睛、`r*` 嘴、`h` 腮红）；
- `layout.json` 数组：`{ key: '<CHARA>_body00' | '<CHARA>_b1' | ..., type: 'group'|'sprite', x, y }`。

在 Phaser `Factory.addCharaImages` 中 `align: 'ct'` 后 `layer.x += layer.offsetX`（`offsetX = 0.5 * width`），抵消后**所有层绘制左上角 = `(item.x, item.y)`**（`layout` 坐标系，非 `atlas.json` 里 `spriteSourceSize`）。

`src/extract.ts` 的 `buildComposedPortraits` 在后端按 `left = item.x` 把 body + `b`/`e`/`r`（及 `h`）合成静态全身立绘 JPG（`library/portraits/...`）和头像 JPG（`library/icons/<id>.jpg`），供图鉴列表和「立绘/资产」标签直接查看。

前端实时播放器（`viewer/story-player.ts`）在 1280×720 舞台上用 `<canvas>` 分层绘制：
- 定位组 `center` 偏移：`groupX = Math.round(1280 * pos) - Math.round(centerItem.x + 0.5)`，`groupY = -Math.round(centerItem.y)`；
- 每个部件 `<canvas>` `left = groupX + item.x`，`top = groupY + item.y`；
- 按当前页 `charas` 里的 `body` / `brow` / `eye` / `lip` / `h` 切换对应 `part.key` 显隐（差分名与 layout 后缀完全一致，如 `b4`、`e2`、`r1`）。
- 单图缓存（`bodyXX.png` 与 `atlas.png` 每角色只请求一次）。

### 4.2 ScriptManager 剧本格式要点（`src/script-utils.ts`）

- `dic` 字符串/对象字典；`texts`（正文，可能为 `""`）、`names`、`colors`（角色名与台词颜色，支持十六进制）、`bgs`、`bgms`、`effects`、`voices`（直接是 mp3 文件名）、`waits` 为与页数等长的平行数组（后几个用 `dic` 下标）。
- `charas[page]` 是 `dic` 下标数组，指向 `{key, body, brow, eye, lip, h, pos}` 完整状态快照（翻回去直接重放该页快照即可）。
- `others[page]` 为 `{cmd, val}` 指令数组，实际只有三种：
  - `bg_change`: `'c'`（幕布）/`'f'`（淡入淡出）/`'s'`（快速）转场；
  - `action`: `{type: 'jump'|'bow'|'swing'|'vibe'|'slideinL'|'slideinR'|'slideinD'|'attackL'|'attackR'|'attackD'|'avoid', target: [{chara_id, body_file}]}` —— 播放器用 CSS keyframes 还原立绘动作；
  - `emotion`: `{type: 'paa'|'kirakira'|'sweat'|'shock'|'donyori'|..., target: [...]}` —— 官方用 Spine 3.6 图标，播放器用对应轻量 emoji 气泡显示于角色头顶（避免打包额外 Spine 3.6 运行时）。
- `effect` 官方规则：若当前页有 `bg_change` 且下一页 `effects[page+1]` 非空，则提前取下一页的 effect（例如 `effect/frame/recall.png` 回忆框）。
- `waits` 官方语义（`StoryPlayer.onAnimationEnd`）：`-2` 普通点击推进（AUTO 模式加延迟）；`>0` 毫秒后自动翻页；`0` 演出结束立即自动翻页（仅在向前推进时触发，后退查看不会卡住循环）。
- `@N.jpg` H 场景序列帧切图（如 `1@50.jpg`）：单格 1280×720，5 列横排（`cols = floor(width/1280)`），`@` 后数字是总帧数 `frameMax`。播放帧率 **30fps**（官方 `Const.FPS.MOVIE = 30`），是否循环由官方正则 `/[^14]@/` 决定（`1@`、`4@` 单次播完停尾帧，其余循环）。`collect.ts` 同时下载对应的静态封面 `0.jpg` 供 CG 鉴赏页展示。

### 4.3 语音、BGM 与 SE 路径

与官方 `URLFilter` 严格对齐（`voiceSubPath` / `soundSubPath`）：
- 语音（非 `system/`）：`voice/<group>/<file>.mp3`，其中 `group = file.match(/^[a-zA-Z0-9]+(_[a-z]+[0-9]+)?/)[0]`（例如 `MAHO_ca10xxxx.mp3` 归到 `voice/MAHO_ca10/`），URL 为 `res/<上述路径>`。
- 系统音：`voice/system/...`。
- BGM：`res/sound/bgm/<name>.mp3`（循环播放，默认音量 0.4，语音播放时可通过原生 Audio 并行播放）。

播放器支持：点击画面/空格/方向键翻页、上一页/下一页/从头播放、页码下拉跳转、自动播放（等待当前语音播完再翻下一页）、台词回看（最近 200 条）、隐藏文本框、语音重播按钮、`{n1}` 玩家名替换为「オーナー」、阅读进度记忆（`localStorage`）。

## 5. 文件结构与维护命令

- `game.json` / `src/index.ts`：CLH 模块注册与路由（`/api/collect`、`/api/discover`、`/api/collect/status` 等）。
- `src/source.ts`：URL 常量、HTTP 请求包装（Referer/UA/代理/重试）、安全落盘与 JSON 写入。
- `src/session.ts`：会话参数解析 + 浏览器 Console 提取脚本 `CONSOLE_SNIPPET`。
- `src/catalog.ts` / `src/collect.ts`：API 目录聚合与增量更新、按 scope 并发下载与进度上报。
- `src/extract.ts` / `src/script-utils.ts`：本地资源扫描、立绘合成、`library/index.json` 生成、纯函数路径与状态解析（前后端共用）。索引直接实时检查文件系统（不跨运行缓存媒体摘要），保证下载完素材后重新 `extractLibrary` 立即更新完整度/CG/语音列表。
- `viewer/profile.ts` / `viewer/entry.ts` / `viewer/story-player.ts` / `viewer/styles.css`：图鉴配置、路由与播放器。
- `tools/build-seed.ts`：
  - 全量重建（需会话）：`node --import tsx games/artwhirl_r/tools/build-seed.ts --user-id <UID> --token <TOKEN>`（会拉最新目录与缺失剧本 JSON 后打包）。
  - 仅用本地已有缓存重新打包种子（无需会话）：`node --import tsx games/artwhirl_r/tools/build-seed.ts --from-local`（索引在干净临时目录生成，不混入开发机本地下载的媒体引用）。
- 构建前端：`node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; buildViewer({ shell: true, ids: ['artwhirl_r'] })"`。
- 离线测试：`tests/artwhirl_r.test.ts`（含 `vm` 沙箱执行 `CONSOLE_SNIPPET` 的两条路径测试、`extractLibrary` 媒体落盘后索引更新回归测试、目录聚合与路径映射测试）。
