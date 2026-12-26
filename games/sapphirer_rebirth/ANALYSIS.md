# サファイアスフィアR〜RE:BIRTH〜（Sapphire Sphere ~RE:BIRTH~）适配分析

- 游戏页：<https://play.games.dmm.co.jp/game/sapphirer_rebirth_520615>（FANZA / DMM GAMES 浏览器游戏）
- 适配 ID：`sapphirer_rebirth`
- 引擎：**Cocos Creator 3.8 Web**（SystemJS 模块 + Cocos assetManager 序列化格式）
- 状态：**已适配**。剧本与全部核心媒体匿名公开、无地域 IP 限制、完全未加密，剧本与好感文本全量内置种子，开箱即读。

## 1. 鉴权、IP 限制与加密结论

| 项目 | 结论 |
|---|---|
| DMM 游戏页与登录 | 需日本 IP 与 DMM 账号 Cookie（页面自动嵌入 `game.dmm.co.jp` 登录 iframe）。**仅登录游戏需要，拉取资源不需要。** |
| 游戏业务 API | `https://canlangame.15combo.com:8080/`（破晓互动 Xbreak 后端），POST 需 `gameToken` / `sid`，只用来获取玩家进度与解锁状态。本适配**完全不调用业务 API**。 |
| 静态资源 CDN | `https://canlancdn.15combo.com/`（腾讯云 COS/CDN）。**不需要 Cookie/Token/Referer/签名**。 |
| CDN 地域 IP 限制 | **无**。中国大陆直连（`--noproxy '*'`）和海外网络节点均能 HTTP 200 拉取 `h5_v1` bundle、剧本 JSON、语音 MP3、立绘 PNG。只有 DMM 网页本体限制海外 IP。 |
| 资源加密 | **完全未加密**。剧本为明文 `cc.JsonAsset`（UTF-8 JSON），文本字典为明文 JSON（部分键名带轻度混淆前缀不影响索引），语音为裸 MP3（`ID3`），立绘/表情/背景/横幅为裸 PNG/JPG，Spine 为明文 JSON + atlas 文本 + PNG 图集。 |

## 2. CDN 资源清单与版本解析

CDN 根下有两个主要 bundle 根：

- `https://canlancdn.15combo.com/h5_v1/` —— Cocos Web 主包（代码、`assets/resources` 包内资源）
- `https://canlancdn.15combo.com/h5_hd/` —— 远程高清静态资源目录（立绘、表情、背景、图标、横幅、文本字典等直接 HTTP 文件）

Cocos 带 hash 的构建文件名会随版本更新轮换，因此 `src/source.ts` 按以下链路动态解析并缓存在项目 `metadata/` 下：

1. 拉 `h5_v1/index.html` → 找 System.import 的 `./index.<hash>.js`。
2. 主 JS / 子 chunk 中解析 `assets/resources/config.<hash>.json` 与 `assets/main/index.<hash>.js` 的真实路径。
3. 拉取 `assets/resources/config.<hash>.json`（缓存为 `metadata/cocos-config.json`）：
   - `paths`：`{ [index]: [path, assetTypeId, ...] }`，共约 14,344 条路径映射。
   - `uuids`：压缩 UUID 数组。解码规则：前 2 字符保留为 hex，其余每 2 个 base64 字符（`A-Za-z0-9+/`）转为 3 位 hex，拼满 32 位后按 `8-4-4-4-12` 加连字符。
   - `versions.import` 与 `versions.native`：扁平数组 `[uuidIndex, verHash, ...]`，拼 URL：
     - JSON 资产（`cc.JsonAsset` type 等）：`{root}/assets/resources/import/<uuid前2位>/<uuid>.<importVer>.json`
     - 原生二进制（MP3、PNG 等）：`{root}/assets/resources/native/<uuid前2位>/<uuid>.<nativeVer>.<ext>`（扩展名按资产路径 `.mp3` / `.png` 或原生文件类型确定）
4. 文本字典：`https://canlancdn.15combo.com/h5_hd/data/dictionary.json`（8 万余键，值形如 `[' ', '日文正文']` 或对应语言数组，日文取 `[1]`）。
5. 主代码 `assets/main/index.<hash>.js`（缓存 `cache/main-index.js`）：System.register 模块内以明文 JS 字面量打包了数据表：
   - `hero_data.ts`：162 位角色静态数据（`hero_name` 文本字典键、`hero_vcw_icon` 立绘/头像路径、`hero_cv` 声优等）。
   - `BGM.ts`：22 首 BGM 表（下标 `0..21` 对应 `music/battle/b1.mp3` ~ `b21.mp3`，在 `resources` 包内为原生 MP3）。
   - `likedialog.ts`：486 条好感度故事条目（含 `id`、角色键、`unlock_lv`、`title`/`content` 文本字典键）。

## 3. 剧本（主线 / 支线 / 角色故事）

- 位置：`resources` bundle 中 `data/lang/1/story/<storyName>` 类型的 `cc.JsonAsset`（`lang/1` 为日文资源槽，`lang/0` 为中文资源槽，各 **1,066** 篇）。
- 拉取无需鉴权：实测 **1,066 / 1,066 全部 HTTP 200**，共 21,594 句台词。
- Cocos 压缩 JSON 结构：序列化数组内含对象节点 `Assets.Conversations[].DialogNodes[]`、`Assets.Locations[]` 与演员表。每句节点 `Fields` 关键字段：
  - `Dialogue_Text`：正文（部分未翻译支线的文本直接内嵌中文或走字典/参数）。
  - `Actor` / `Position`（LeftSide / Left / Mid / Right / RightSide）、`CharacterId` 等。
  - `UserScript`：逐行 `DialogLayer:方法名(参数)` 指令，由客户端 `executeUserScript` 按正则解析后调用 `DialogPanel` 同名方法（非 Lua/JS eval）。
- 官方脚本指令共约 22 种，适配器转换为播放器节点字段：
  - `ChangeBg` / `ChangeBgMusic`：更新当前背景索引 / BGM 索引并向下游继承（纯舞台指令且无文本、无震屏的节点会被折叠合并，不浪费一次点击）。
  - `UseFace(pos, actorId, faceIdx, delay)`：设定对应槽位立绘的表情下标；`ActorFlipMode` 左右翻转；`ActorMove` / `ActorFadeTo` / `ActorBright` 等映射槽位增减；`ActorShake` / `BgShake` 记 `shake`。
  - 分支：`OutgoingLinks` 多后继生成 `next` 数组与按钮标签 `c`（取选项 `Menu_Text` 或前 40 字正文），播放器显示选项按钮跳转。
- 语言真相（重要）：`Fields.Language` 字段恒为 `'zh-CN'` 不可信。按正文假名数（≥10）判定：
  - **918 篇**已日文化（正文为日文）。
  - **约 148 篇**官方在 `lang/1` 仍发布中文原文（部分主线早期 `c0s0...`、全部 `clds*`/`cys*` 等支线与 `prologue`）。这些在目录中标注 `中文未译` 标签并保留官方原文，不丢弃。
- 分类前缀：`c*`（主线/章节）、`cf*`/`ch*`/`cn*`/`cz*` 等支线活动、`chs*`（角色章节）、`hero_<id>`（角色短语音/台词）、`hero_h<id>`（角色独白长语音，非 R18 场景）等。`hero_<id>` 与 `chs<id>...` 直接关联角色 ID，主线/支线归入 `main` 总览并按出场角色关联。`hero_11` 这类条目实际只有一两句角色问候台词，属于官方数据结构本身。

## 4. 配音（`jp1` 与官方 `jp` 路径笔误）

- `resources` bundle 中 `voice/jp1/...` 下有 **3,204** 个原生 MP3（日文语音），另有 `voice/zh` 等目录。
- 路径命名：`voice/jp1/<story去末段e后的前缀>/<storyName>j<序号:03d>`，例如剧本 `c1s5e2l0` 的配音在 `voice/jp1/c1s5/c1s5e2l0j001.mp3`。
- 官方客户端 `DialogPanel` 的代码在 `lang==1` 时尝试的路径写成了 `voice/jp/`（实测 404，客户端自身回退也有问题），而 bundle 里真实资源全在 `voice/jp1/`。适配器直接按 `voice/jp1/...` 解析：
  - 全库可匹配到 `voice/jp1` 实际 MP3 的台词共 **3,197** 条（占索引语音 100%，仅个别非标准命名行未配 `voice`）。
- 角色档案语音：客户端 `hero` 语音字段（如 `music/herobs/hero13bs2.mp3` 等路径）在 `h5_hd` 远程目录或 bundle 内，均匿名 200，按 `media-resolve?k=voice` 直接拉取 MP3。

## 5. 立绘、表情、背景与横幅

全部为明文 PNG/JPG，未加密：

- 立绘（原画）：`https://canlancdn.15combo.com/h5_hd/hd/icons/role/vdrawing/jq_r_<id>.png`（例如 `jq_r_013.png` 尺寸 `1110×720`，透明背景）。
  - 实际角色 alpha 范围约在 X `337..751`、Y `22..720`，因此立绘本体居中偏置已在立绘图内自带透明边距中体现。
- 表情差分：`https://canlancdn.15combo.com/h5_hd/hd/icons/role/face/<FaceFiles[i]>`（例如 `face_013_5.png`，尺寸约 84×89 或更大）。演员 `FaceFiles` 数组给出可选表情文件名，`FacePosX` / `FacePosY` 定位表情图。
  - 官方 `DialogPanel.UseFace` 公式：`anchor(0,1)`，`setPosition(FacePosX, 720 - FacePosY)`，立绘 `SizeMode.RAW` 高 720px，等价于**以立绘顶部为原点的左上角坐标 `(FacePosX, FacePosY)`**。适配器按 `k = 720 / naturalHeight` 等比放置表情图，与官方完全一致。
  - 部分演员（如 `jq_r_062.png`）`FaceFiles` 为空数组，官方客户端同样跳过表情叠加，属正常现象。
- 头像/列表小图：`h5_hd/hd/icons/role/list/...`。
- 角色横幅：卡片横幅图 `hd/icons/role/fx/fx_<id>.png`（`cg` 栏展示 1 张角色横幅，点击可弹大图查看原尺寸）。
- 剧情背景：`https://canlancdn.15combo.com/h5_hd/hd/scene/<Pictures[0]>`。
  - 全 1,066 篇脚本中实际 `ChangeBg` 引用到的 172 个不同文件名里，**160 个匿名 200**；12 个 404 全部来自上游数据自身的拼写错误或废弃旧图（如 `.jpg` 空名、`sc_jq_cl4_2jpg` 缺扩展点、`cg_h385.jpg` 与部分旧 `jqjm_bg_*`），非权限或防盗链问题。播放器遇到失败时保留上一张有效背景。

## 6. 官方“动态立绘”（Spine）真相

`resources` bundle 内有 `hd/armatures/lihuispine/Lihui_<id>` 与 `hd/armatures/lihuispine_D/Lihui_<id>` 两组 `sp.SkeletonData`（资产 type 12），共 322 条 skeleton 索引：

- 每个 SkeletonData 的 import JSON 内嵌 `_skeletonJson`（Spine `3.3.07` 明文 JSON）与 `_atlasText`（单页图集文本），`textures` 引用对应原生 PNG。
- **骨架实质**：抽样全库多个角色的 `_skeletonJson` 均只有 3 根骨骼（`root`/`jq`/`xq`）、2 个 slot（`xq`、`xq2`）和单张约 `940×902` 的卡面图：
  - `effect1`：alpha 固定显示卡面 `xq`（即静态卡面，官方 `defaultAnimation` 取它）。
  - `effect2`：1 秒左右的 `xq` 滑出 + `xq2` 淡入切换转场（带 `loop` 播放会循环播放切换效果，可在动画下拉切换查看）。
  - 部分角色的 `lihuispine` 与 `lihuispine_D` 内嵌完全相同的贴图 md5（如角色 13），因此两个页签画面一致是上游资源本身如此。
  - Canvas 渲染坐标坑：仓库内 vendored 的 `spine-3.8.js`（pixi 系构建）骨骼 `matrix` 的 `d` 已为 `-1`，即 `computeWorldVertices` 输出的世界坐标**已经是 Y 向下**的屏幕坐标系（与 atlas `u/v` 同向），Canvas2D 绘制时必须直接 `ox + x*k, oy + y*k`，**不能再做 `oy - y*k` 的二次取反**（二次取反会导致立绘上下颠倒）。
- 运行兼容：内置的 Spine 3.8 JSON 读取器仅对 `version !== 3.8` 打印一条 `console.error` 而不改变任何解析分支，因此在解析前把 `skeleton.spine` 规范为 `'3.8.99'` 消除误报，渲染几何完全不变。
- 渲染方式：因仓库 `pixi-spine`（Spine 3.8 构建）与 3.3 旧版 JSON 配合有额外警告，本适配在 `viewer/spine-player.ts` 用 `vendor/spine-3.8.js`（`spine-core` 3.8 骨架/动画/变换计算）+ 自写 **Canvas 2D 三角网格纹理映射渲染器**（支持 region/mesh UV 变换、atlas `rotate`、clipping attachment、alpha 与缩放居中对齐），零 WebGL 依赖，直接由壳层 `new profile.Player(host)` 挂载到 `#role-portrait-motion`。

## 7. 好感故事（likedialog，486 篇）

- 客户端 `likedialog.ts` 表内 486 条好感条目分别属于特定好感度解锁等级（如 lv50/100/200），`title`/`content` 指向 `dictionary.json` 文本键。
- 正文为单段长篇散文（中位约 820 字、最长约 1,761 字），无逐句配音/立绘指令。
- 适配器将其按角色与好感等级整理为独立条目（标签 `好感`），按自然段切分为可逐段点击阅读的章节节点，并配上该角色立绘与背景（可正常翻页/自动播放/回看）。

## 8. 内置种子与按需下载

- `seed/catalog.json.gz`（约 1.41 MB，解压约 8.32 MB）预置完整目录：
  - **163** 个目录项（162 角色 + `main` 全部剧情总览）。
  - **1,552** 篇剧情（1,066 游戏脚本 + 486 好感散文），23,548 句节点文本。
  - 322 条动态卡面模型描述、角色静态立绘/头像/横幅/语音引用。
- 首次安装免下载即可打开全部 1,552 篇剧情的文本、背景与立绘布局；播放器播放时媒体通过 `GET /games/sapphirer_rebirth/api/media-resolve?k=...&u=...` **按需即时从官方 CDN 下载并本地缓存**（语音 MP3、背景 JPG/PNG、立绘/表情 PNG、BGM MP3、Spine 模型三件套）。
- 离线批量预下载（后台 worker 执行 `POST /api/collect`，支持 `ids` + `scope`）：`scope` 支持 `all`、`portraits`、`cg`、`stories`（剧情背景/立绘等媒体）、`voices`（角色与剧情配音），写入 `library/media/...` 并更新 `library/index.json` 与 `metadata/collection-status.json`。单条上游 404（如拼错的背景图）计入 `skipped` 而不中断整批任务。
- “同步最新目录与剧本”走 `/api/discover`（discovery service），重新拉取线上最新 Cocos 配置、文本字典与全部剧本，无需 Cookie。

## 9. 验证记录

- `npx tsc --noEmit`：0 错误。
- `node --import tsx --test tests/sapphirer_rebirth.test.ts`：5/5 通过（UUID/索引解码、SkeletonData 序列化解包、剧情指令/表情/分支编译、好感散文切章、种子与 profile 契约一致性）。
- 独立临时 dataRoot（全新种子安装）+ 独立 Chrome CDP（不触碰 8787 正式服务）实测：
  - 目录 163 项、角色页 3 个立绘页签与 1 张横幅缩略图即时加载（582px），点击横幅弹出 `#image-dialog` 正常显示大图。
  - Spine 卡片 canvas 正常绘制非空像素（像素重心 X 比例约 0.514，垂直分布符合人物轮廓），切换页签后正常销毁重建，**0 控制台错误 / 0 异常**。
  - 角色语音页点击 `.voice-choice` 正常播放远程 MP3。
  - 剧情 `第1幕 5-2`（`c1s5e2l0`）打开即播：背景（1422px）、双立绘与表情叠加（`FacePosX/Y` 定位）、每句切换不同配音（连续步骤播放 15 个不同语音 MP3）、BGM `b5.mp3`、回看记录、结束遮罩与关闭销毁全部正常。
  - 经 HTTP 触发 `POST /api/collect`（`ids:['11'], scope:'voices'`）由后台 worker 子进程下载完成，状态 `state:'ready', saved:2, failed:0`，`library/index.json` 语音本地路径回写成功。
