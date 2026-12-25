# ラスト・ロストパラダイス（Last Lost Paradise / `llp_496728`）适配说明

DMM 页面：`https://play.games.dmm.co.jp/game/llp_496728`
适配目录：`games/llp/`（游戏 ID `llp`）。仅包含未加密公开客户端资源、内置编译剧本、公开 CDN 按需下载与本地鉴赏播放器。

## 1. 资源来源、鉴权与加密结论

| 项目 | 结论 |
| --- | --- |
| 游戏引擎 | Unity WebGL（YooAsset 资源管理，包名 `dxblClient`） |
| 资源 CDN | `https://lsz-cdn.ingame.jp/dxblClient/WebH5/WebGL/0.0.0.4/`（CloudFront / 直连对象存储域名） |
| 资源鉴权 | **完全匿名公开**：`GET` 直链返回 HTTP 200，无需 DMM Cookie / 登录态 / 签名 token。未解锁的剧本、立绘、CG、语音均可全量下载。 |
| 剧本获取 | 不走游戏 API 解锁校验；剧本数据在 `dataTable` bundle 内的 `sys_dialog`、`sys_dialog_group`、`sys_fate_cg`、`sys_guide*` 等二进制数据表 + `lan_Jp.bytes` 日文字典中。 |
| CDN IP 限制 | 资源本身无 Referer/地域 ACL；**中国大陆直连 `lsz-cdn.ingame.jp` TLS 握手被 RST**，需要通过代理访问（本机可用 `HTTPS_PROXY=socks5://127.0.0.1:1080`，`HTTPS_PROXY=http://127.0.0.1:18788` 对该域名不通）。 |
| 资源加密 | **未加密**。bundle 为标准 `UnityFS`（UnityPy 直接读取）；剧本/配置表为 YooAsset 原始二进制序列化（非加密）；语音在 CRI ACB/AWB 内已是 **AAC `.m4a` 裸流**（无需 HCA 解密）；视频为 **原始 MP4**（RawFilePackage 直接存放，非加密 USM）。 |
| 代理环境变量 | 服务端所有外部请求经 `fetchModuleResource`（支持 `HTTPS_PROXY` / `socks5://`）。启动本地服务器前设置：`set "HTTPS_PROXY=socks5://127.0.0.1:1080"` 并确保 `NO_PROXY=127.0.0.1,localhost`。 |

## 2. 版本与 YooAsset 二进制清单

- 当前线上版本通过 `GET <CDN_BASE><Package>.version` 获取（纯文本，如 `0.0.12.25.1000`），再请求 `<Package>_<ver>.bytes` 二进制清单：
  - `DefaultPackage`（立绘切片、CG、头像、背景、图标、数据表）
  - `LangPackage`（`lan_Jp.bytes` 与按 bank/分片打包的 CRI 音频 ACB/AWB）
  - `RawFilePackage`（`shipvideo` 立绘视频 MP4、`videoasset` 过场动画 MP4）
- 二进制结构（`src/manifest.ts` `parseManifest` 顺序解析，已在全部 2861 + 476 + 154 个包上验证字节对齐到 EOF）：
  - 头 `OOY\0` + `i32` 版本 + `u8` flag + 3 个 `i32` + 4 个 `u16` 长度前缀字符串（pipeline / pkg / pkgVersion / buildTime）+ 标签与路径表。
  - 资产条目：`str name` → `u16 extraCount + u16[]` → `i32 bundleIndex` → `u16 depCount + i32[]` → `u16 tag`。资产区结束后跳过连续 `0x0000` u16。
  - 包条目：`str name` → 33 字节固定段（`[4..20)` 16 字节 MD5、`[24..28)` u32 size）→ `u16 tagCount + u16[]` → `u16 depCount + u32[]`。
  - 下载 URL：`<CDN_BASE><stem>_<md5><ext>`（包名含 `(clone)` 或空格均兼容）。
- 解析结果缓存在项目目录 `cache/manifests/<pkg>.json`（20 分钟 TTL，网络失败时回退缓存）。资源 URL 映射缓存于 `metadata/adv-map.json`。

## 3. 资产格式与映射规则

- **数据表与多语言文本**：`dataTable` bundle 内为自定义二进制数据表，`unity_export.py` 按字段 schema 还原为 JSON 行（`metadata/adv-map.json` 关联后编译）；`lan_Jp.bytes` 为键值字符串表（`S_Dialog_<id>_Content`、`S_Ship_<id>_Name`、`S_Avatar_<id>_Name` 等，约 3.4 万键）。只收录有日文文本的剧本。
- **立绘（两种）**：
  1. **动态立绘**：`sys_avatar` 中 `Spine == 2` 的角色对应 `RawFilePackage` 的 `shipvideo/<ShipAvatarID>.mp4`。视频为 **1000×1500 上下排列的 RGB + Alpha**（TopBottom matte）：`unity_export.py` 用 ffmpeg 将上半 RGB 与下半 alpha 做 `alphamerge` 转成 **VP9 `yuva420p` WebM**（带透明通道），并截取中帧 PNG 作为封面（`media/portrait/shipvideo_<id>.webm` / `.png`）。前端 `<video autoplay loop muted playsinline>` 直接播放带透明通道立绘。
  2. **静态立绘**：`icon_fightbighead` 单图 bundle 中的 `FightBigHead`（512×512 RGBA PNG），导出到 `media/portrait/fight_<RoleAvatarID>.png`。剧情内通过 `sys_avatar` 的 `AvatarID`（对应剧本行 `NPCID`）在 `advMap.actors` / `actorStatic` 查找立绘。
- **CG**：
  - 39 张 `シップミート` 角色羁绊 CG（`icon_shipmeet/<ShipID>`，1624×750）→ `media/cg/meet_<ShipID>.png`，挂载到各角色 `cg` 和 `main` 汇总页。
  - 避难所（Rescue）解锁/开放插画（`icon_rescue` 下 `*_Open` / `Open_*`，650×650）→ `media/cg/rescue_<key>.png`（`main` 汇总页）。`Lock_*` 素材不混入解锁 CG。
- **背景**：`icon_bg` 图集 bundle 中的背景纹理（`FateBg` 1624×750、`Common` 等共 60 个键）→ `media/bg/bg_<key>.png`。
- **语音 / BGM**：`LangPackage` 中 bundle 名形如 `_audioasset_<bank>[_shard_N].bundle`（如 `dialog_jp`、`ship_jp`、`sound_jp`、`fate_jp`）。每个 bundle 内含若干 `AudioClip`，UnityPy 读出的样本即 `.m4a`，批量提取到 `cache/clips/<bank>/` 后硬链接到 `library/media/voice/` 或 `library/media/bgm/`。同一分片并发请求通过 `audioBatchInflight` 合并为一次解包。
  - 角色语音：`sys_ship.Audio`（派遣/行军/展示/战斗）与 `sys_fate_cg`（`Type == 'Audio'`）中在 `ship_jp` bank 存在的条目 → `tag: 's:<id>'`。
  - 剧情语音：`sys_dialog.Audio` → `tag: 'd:<AudioId>'`（依次查 `dialog_jp`、`dialog_cn`、`dialog_cn2` bank）。
  - BGM：`FortBGM` / `TunnelBGM`（查 `sound_jp` / `sound_cn`）。
- **过场视频**：`videoasset` 下的原始 MP4（如 `StartVideo.mp4`）→ `media/video/StartVideo.mp4`，在剧情播放器顶栏「▶ 剧情动画」弹窗内播放。

## 4. 剧本编译与角色归属

- 剧本唯一标识 `st-<DialogGroupID>`，存放 `library/stories/st-<gid>.json`，全部为内置可播（`downloaded: true, complete: true`），共 **212 篇**日文剧本、794 句对白、418 句带语音。
- 步骤格式（纯 JSON，无额外编码）：
  - `{k:'bg', v:'FateBg'}`、`{k:'bgm', v:'FortBGM'}`
  - `{k:'actor', slot:0|1, u:'<NPCID>', pos:'LEFT'|'RIGHT'}`、`{k:'out', slot}`
  - `{k:'say', speaker, text, voice:'d:<id>' | ''}`
- 角色归属：`main`（剧情与 CG 总览，收录全部 212 篇与全部 CG）+ **67 艘舰船角色**（`ch<ShipID>`，`sys_ship` 66 + 其他舰船共 67）。每篇剧本的 `character` 为主说话舰船，`characters` 为全部出场舰船合集，因此从多个出场角色的「剧情」标签都能打开同一篇剧本。
- 分类：`fate`（角色羁绊，39 篇，`sys_fate_cg` `Type='Dialog'`）、`storyGuide`（世界观剧情，`sys_guide_story`）、`guide`（引导对话）、`tunnel`（探索对话）、`base`（基地对话）等，支持按分类筛选标签。

## 5. 代码结构与交互能力

- `src/manifest.ts`：YooAsset 版本与二进制清单解析、`buildAdvMap`（立绘/CG/背景/音频 bank/视频 URL 映射）。
- `src/story.ts`：`compileLlpData` 纯函数编译器（数据表 + `lan_Jp` + `AdvMap` → 角色目录、索引、剧本 JSON）。
- `src/unity.ts`：Python 常驻 worker 池（`python unity_export.py serve`，默认 3 进程轮询），进程及 stdio `unref` + `process.on('exit')` 回收，不阻塞 CLI/测试退出；`closeUnityWorkers()` 供测试显式清理。
- `python/unity_export.py`：数据表解析、纹理导出 PNG、CRI 音频批量解出 `.m4a`、ShipVideo RGB+Alpha → WebM。依赖 `requirements.txt`（`UnityPy==1.25.4`、`Pillow`、`imageio-ffmpeg`）及系统 `ffmpeg`。可通过 `npm run setup:python -- llp` 安装到 `.tools/python/llp`（无该环境时自动回退系统 `python`）。
- `src/source.ts`：`Source.resolve(kind, u)` 统一解析并缓存（内存 + 本地磁盘文件检查），支持 `actor`（`v:` 动态 / `f:` 静态 / 裸 NPCID）、`icon`、`cg`（`meet:` / `rescue:`）、`bg`（支持 `shipbg:`）、`bgm`/`se`、`voice`（`d:` / `s:`）、`video`。
- `src/catalog.ts`：`syncCatalog` 在线同步三清单与数据表生成 `library/index.json`、`metadata/catalog.json`、`metadata/adv-map.json`、212 个剧本文件（保留已有本地下载状态）；`buildSeedFiles` 生成种子文件集。内置种子 `seed/catalog.json.gz`（约 0.15 MB）解压后开箱即播全部 212 篇剧本（资源按需在线拉取或预下载）。
- `src/collect.ts`：按 `scope`（`all` / `portraits` / `cg` / `stories` / `voices`）下载角色立绘（含动态 WebM + 静态 PNG）、头像、CG、角色语音以及角色剧本内引用的 `d:` 语音（保证剧情离线配音），写入 `state/llp-status.json` 供宿主 `/api/status` 轮询，同时驱动宿主下载队列。
- `src/index.ts`：标准 `GameAdapter`（`createService`、`createDiscoveryService`、`extract`），接口 `/api/media-resolve`、`/api/status`、`/api/collect`（`acquirePackLock` 保护，后台执行）、`/api/discover`。
- `viewer/`：
  - `profile.ts` 角色过滤/路由/`roleContent` 与 `scopes`。
  - `character-view.ts`（`LlpCatalogView`）：自定义卡片列表（懒加载头像）、动态立绘 `<video>` 与静态立绘切换、CG 懒加载缩略图与全屏弹窗、未预下载语音点击即时解析播放。
  - `story-player.ts`（`LlpStoryPlayer`）：16:9 舞台、背景图、左右双立绘槽（支持静态图与动态透明 WebM）、台词框、当前语音重播、BGM 循环与开关、语音开关、自动播放、剧情记录（backlog）、背景切换下拉框、「▶ 剧情动画」过场视频弹窗、`StoryControls`（上一句/下一句/从头/全屏/关闭）与方向键/空格导航，记忆播放进度。
  - 构建：`node --import tsx -e "require('./tools/build-viewer.ts').buildViewer({ shell: false, ids: ['llp'] })"` 仅产出 `dist/module.js`（不改动共享壳 `app/viewer/app.js`）。

## 6. 测试

- 离线单元测试：`node --import tsx --test tests/llp.test.ts`
  - 覆盖二进制清单解析、AdvMap 映射、剧本编译器（日文过滤/多角色归属/fate 与过场视频映射）、内置种子恢复（67 舰船 + `main`、212 篇剧本）、服务路由参数校验。
- 真实浏览器 E2E（CDP 9333 Chrome，代理 `socks5://127.0.0.1:1080`）：实测角色卡片与头像、动态 WebM 立绘播放（含透明通道与帧推进）、静态立绘切换、CG 缩略图与弹窗、语音播放、UI 下载按钮与全量 `/api/collect` 落盘、剧情播放器背景/立绘/文本推进/后退/换背景/backlog 与过场视频播放。
