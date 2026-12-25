# テクロノス（TechCronoss X）适配分析文档

> 游戏地址：`https://play.games.dmm.co.jp/game/techcronossx_53872496`（DMM GAMES 平台，TECHCROSS 开发，Unity WebGL）

## 1. 核心调查结论（鉴权 / 未解锁剧本 / IP 限制 / 加密）

**结论：完全可以适配。剧本、立绘、CG、语音、BGM、视频全部走公开静态 CDN，不需要登录 DMM、不需要 Cookie / Token / 签名头，可以全量拉取未解锁剧本。**

| 调查项 | 实测结论 |
| --- | --- |
| 资源是否需鉴权 | **完全不需要鉴权**。直接 HTTP GET 返回 `200`，不校验 `Referer`、Cookie 或任何鉴权头，也不走游戏后端 API |
| 能否拉取未解锁剧本 | **可以 100% 全量拉取**。所有剧本都是静态 Addressables bundle 里的 UTF-8 明文 TextAsset（Maxro 宏脚本），服务端不校验解锁状态。本模块内置编译后剧本 **1,978 篇**（含主线、角色剧情/H、赛季活动 Quest、Legekuro H 回想、角色语音集等），台词 **137,894 句**，配音行约 **49,309 行** |
| 资源 CDN 与 URL 规律 | 域名：`https://contents.techcronoss.techcross.co.jp`（CloudFront 前端，`65.9.130.x`）。远端 bundle 路径：`/ServerData/WebGL/<hash>.bundle`；本地首包内置 bundle 路径：`/ServerApp/StreamingAssets/aa/WebGL/<hash>.bundle` |
| CDN 是否限制 IP | 分两层：① CDN 应用层**不做地域封锁/鉴权**，经代理（如本地 SOCKS5 `127.0.0.1:1080`）请求全部 `200`；② **中国大陆直连被网络层阻断**：实测 `--noproxy '*'` 直连 `contents.techcronoss.techcross.co.jp`（CloudFront IP）在 TLS ClientHello 后立即 `Recv failure: Connection was reset`（curl exit 35），连 `catalog_1.1.1.hash` 都拉不下来。因此**大陆环境下运行需要配置代理（`HTTPS_PROXY` / 系统代理）** |
| 资源是否加密 | **全部未加密**。① Addressables 二进制 catalog（`0x0DE38942` magic）未加密，可直接解析 key → bundle URL 映射；② 所有 AssetBundle 为标准明文 `UnityFS`；③ 剧本为明文 UTF-8 自定义宏脚本；④ 音频（语音/BGM/SE）为 CRI `@UTF` 封装的 ACB/AWB，**内部音轨直接就是 AAC `.m4a`（`ftyp` 头）或 OGG**，无 HCA 加密、无密钥；⑤ 动态 CG / H 场景动画为 CRI USM 视频（`@SFV` 视频帧直接拼接导出 IVF 再转码 MP4），无加密 |
| 立绘 / 动态 CG 格式 | **Spine 4.2 二进制**（`.skel` + `.atlas` + PNG 图集，`Character/st/` 站立 Spine 立绘 99 个，`Character/ac/` Assist2D 动态动作 Spine 79 个） |
| 静态 CG / 背景 / 头像 | bundle 内标准 `Texture2D` + `Sprite`，UnityPy 导出 PNG（背景约 2048px 宽、静态 CG 1280px 等）。`Novel/Still/` 下共 1,596 个 key（主线/活动 CG + 大量 `Legekuro` H 场景静态 CG），`Character/ui/` 为方形角色头像（157 个） |

### Addressables catalog 与 CRI bank 映射

- Catalog URL：`https://contents.techcronoss.techcross.co.jp/ServerData/WebGL/catalog_1.1.1.bin`（约 12.4MB，magic `0x0DE38942`；同名 `.hash` 文件可用于检查版本更新）。
- 解析：复用 `games/dotabyss/src/addressables.ts` 的 `parseAddressables`（`src/addressables.ts`），把 `{RemoteLoadPath}/WebGL/` 与 `{UnityEngine.AddressableAssets.Addressables.RuntimePath}/WebGL/` 前缀映射为上面的两种 URL，得到 **33,598 个运行时 key**（已剔除登录背景、主界面 UI、战斗 UI、字体等非必要资源后入库用于定位）。
- 语音 / BGM / SE 定位（关键细节）：
  - 剧本语音 tag 如 `cs_amaterasu_aya_2025_01_mc_03_01`、`chs_...`、`chc_...`，对应 Sound 表（`Sound/` 下 CSV TextAsset，`タグ名` 列）中的 `cue`（如 `'0001'`）和 `path`（如 `voice/character/mc/<unit>/cs_<unit>`，对应 bank 名最后一段）。
  - 仅靠 tag 无法直接知道 cue 所在 bank 的文件 hash，因此模块通过解析全部 CRI bundle wrapper 中的 MonoBehaviour `_bundleName` 引用（`cri-resolve` + 离线构建的 `bank_urls.json` 内置缓存）建立 **bankName → 精确 bundle URL** 映射（覆盖 30,936+ 个语音/音效/BGM tag）。
  - 运行时 `resolveSound` 先查 `metadata/sounds.json` 的精确 bank URL，下载后用纯 Python ACB/AWB 解析器（`python/unity_export.py` 的 `parse_utf` / `parse_awb` / `acb_audio`）按 `cue` 从 AWB 切出对应 `.m4a`（无需 ffmpeg 即可输出可直接播放的 AAC m4a），保存到 `media/acb/<bank>/<cue>.m4a`。未命中精确 URL 时回退 `CRIAssets/WebGL/<row.path>` 候选 bundle。

### 剧本脚本语言（Maxro 宏系统）要点

- 全局宏定义在 `Novel/Script/subscript`（`[+Macro Label=...]` / `[/Macro]` 嵌套块，其中 `Maxro` 是引擎拼写变体 `Maxro` 与 `Macro` 并存；Tween 定义 `[Tween Label=... Type=X/A/C/S ...]` 共 135 个）。
- 对话标签：`[+Maxro Label=セリフ / セリフ2 / セリフのみ / セリフ無言 ... V1=说话人 V2=表情差分 V3=语音tag]`，正文在闭合 `[/+Maxro]` 之间。已扩展识别 `セリフ表情差し込み`、`セリフ32` 等所有以 `セリフ` 开头的变体。
- 立绘：`[+Unit ...]`（出场/移动）、`[+Sprite ...]`（差分切换，`V2`/`V4` 表情码映射为 `em_<face>`）、`[-Unit]`（退场）。槽位由 Label 哈希到 1~900（或显式槽位），前端映射为 x% 位置。
- 背景 / CG：`[Item Path=Novel/Background/... Type=Image2D]` 与 `[Item Path=Novel/Still/...]`；黑场用 `black_image` alpha 控制 `blackout` 步骤，纯黑/纯白映射为 `#black` / `#white`。
- 音乐音效：`[+Sound Path=bgm_adv_xxxx]`（区分 BGM 与 SE）、`[+MoviePath]`/`[MoviePath Path=CRIAssets/...]` USM 视频。
- 行内控制码清理：`cleanText` 会移除 `{f1:名字,表情}`、`{立ち絵口パク:...}`、`{Initialize}` 等 `{...}` 控制片段以及 `${...}` 变量占位符，避免台词里出现未渲染的宏文本。

## 2. 实现架构

目录 `games/techcronoss/`：
- `game.json`：模块元信息（id `techcronoss`，label `テクロノス`）。
- `requirements.txt`：`UnityPy`、`Pillow`、`imageio-ffmpeg`（USM 转码用，无需用户单独安装 ffmpeg）。
- `src/`：
  - `addressables.ts`：catalog 解析、`key -> bundle URL` 转换、CRI wrapper/bank 解析、`CATALOG_URL`。
  - `story.ts`：Maxro 脚本 tokenizer + 宏展开编译器（`parseAttrs` / `cleanText` / `compileStory` / `extractMacros` / `extractTweens`），输出紧凑编码 steps（`steps-codec.ts`）。
  - `catalog.ts`：`canonicalId` / `collectionScope` / `buildCatalogFiles`（97 个角色 + `main` 合集，1,978 篇剧本，203 个 Spine skeleton 条目，57 个动态 Assist2D CG 条目）。内置种子 `seed/catalog.json.gz` 约 **6.76MB**（解压 46.2MB，远低于 128MB 限制）。
  - `source.ts`：`ensureBundle`（带原子写入、magic 校验与 4 次重试）、`TechCronossSource`（按需解析 bg / ev / icon / spine / voice / bgm / se / movie），音轨提取支持 bank 精确匹配与回退搜索。
  - `collect.ts`：按 scope 批量预下载/导出指定角色立绘、CG、视频、语音、剧情资源。
  - `unity.ts`：Python worker 池（调用 `python/unity_export.py`，支持 `spine`、`image`、`acb-bank`、`usm`、`scripts`、`sound-csv` 等 op）。
  - `index.ts`：`createService` / `createDiscoveryService` / `extract` / `buildSeedFiles`，提供 `/api/keys-refresh`、`/api/media-resolve` 等服务端路由。
- `viewer/`：
  - `entry.ts`：向宿主注册模块，挂载 `profile`、`Player`（`SpinePortraitPlayer`）、`storyPlayer`。
  - `spine-common.ts`：Spine 4.2 WebGL 运行时（Pixi v7 + `@esotericsoftware/spine-pixi-v7` 依赖由宿主打包），懒加载 `.skel`/`.atlas`/PNG，表情映射 `applyFace`（`em_*` / 短表情码映射），unit -> spine key 解析。
  - `spine-player.ts`：立绘播放器（`load(model, {animation, assetRoot})`），支持下方表情按钮切换（`差分1`、`笑顔` 等）、Skin 选择、动画播放与自动 resize。
  - `character-view.ts`：`createView` 负责在宿主角色页增强 CG 卡片懒加载缩略图（图片或 USM 视频海报帧）、视频弹窗播放（2720px 原生分辨率），并给宿主 `#role-media` / `#role-voices` 绑定捕获阶段拦截，点击时即时从 CDN 拉取/转码后播放。
  - `story-player.ts`：ADV 剧情播放器（16:9 舞台），支持背景（图片或黑/白纯色）、EV 静态 CG 叠加、USM 视频层、Spine 4.2 多立绘（多角色按槽位 x 分布与统一高度缩放，表情差分实时切换）、打字机文本与说话人、语音播放（`media/acb/...m4a`）、BGM 循环与音量、SE 播放、闪白/震屏/暗转、台词回溯、自动播放、键盘（空格/方向键/Home/Esc）与点击推进、localStorage 进度记忆。
- `tests/techcronoss.test.ts`：4 组单测（宏/对话/立绘/Still/电影/声音编译、属性与 cleanText 与 steps 编码往返、id/scope/catalog 构建、内置种子解压与宿主 API 路由）。
- `python/unity_export.py`：UnityPy 导出 Spine/TextAsset/Texture2D/Sprite，纯 Python ACB(`@UTF`)/AWB(`AFS2`) 解析并按 cue 输出 `.m4a`，USM `@SFV` 提取 + `imageio-ffmpeg` 转码为 H.264 MP4（2720×1280 等原始分辨率）。

## 3. 验证结果

- `npx tsc --noEmit`：无 techcronoss 相关错误。
- `npm test`：全仓 **50/50 通过**（含 techcronoss 4 组单测，覆盖种子解压预算与 API 服务）。
- 真实 Chrome（CDP 9333）+ 本地服务（`--port 8795`）E2E 验证（全部 **0 JS 异常**）：
  - 角色图鉴 98 张卡片正常渲染；`ch001` 立绘容器恢复宿主 `position:absolute; inset:0 0 34px` 布局后，Spine 4.2 canvas 成功渲染（13 个表情按钮、6 套 Skin），切换表情按钮正常切换 active 与立绘。
  - 动态骨骼（Assist2D `kind:'cg'`）内联预览成功创建 canvas。
  - CG 鉴赏 30 项懒加载：点击静态 CG 走宿主 `#image-dialog` 打开 1280px 原图；点击動画按钮弹出 `<video>` 播放 2720×1280 USM MP4（`readyState=4`）。
  - 语音 tab 点击角色语音按钮成功解析并播放 `chs_...` m4a（`paused:false`）。
  - 剧情播放器：`EP01` 背景 2048px 正常显示、立绘与配音正常推进（`ArrowRight`/点击均可）、`cleanText` 后无 `{...}` 残留；`H01` 推进到 `[Movie]` 步骤时舞台内 `.tcx-movie` 自动播放 2720×1280 USM 视频（`currentTime` 正常增长，无报错）。

## 4. 使用与注意事项

- 因为剧本已内置在 `seed/catalog.json.gz` 中，开箱即可浏览目录、播放全部已编译剧本的文字（BGM 等音频首次播放时按需从 CDN 下载对应 bank 后缓存）。
- 立绘、CG、视频、语音在首次点击/播放时自动从 `contents.techcronoss.techcross.co.jp` 下载并转换缓存到项目 `library/media/`，无需先跑全量 collect；如需预下载可点界面上的下载按钮走 `collect` 队列。
- **大陆网络环境请务必为 Node 服务配置代理**（如启动前设置 `HTTPS_PROXY=http://...` 或 `socks5://...`），否则直连 CloudFront 域名会在 TLS 握手阶段被重置。
- 版本更新时 `syncCatalog` 会重新拉取 `catalog_1.1.1.bin` 与剧本 bundle、CRI wrapper 重建 bank URL 映射，并增量补充新角色/新剧本。
