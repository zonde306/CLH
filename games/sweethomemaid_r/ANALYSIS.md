# スウィートホームメイドR（sweethomemaid_r）适配与逆向分析

## 1. 游戏入口与引擎

- 官方入口：`https://play.games.dmm.co.jp/game/sweethomemaid_r`（DMM GAMES 的 `R` 版，原名 スウィートホームメイド）。
- **引擎：Cocos Creator 3.8.8（WebGL / web-mobile）**，不是 Unity。
- 启动壳页位于 `https://api.sweet-home-maid.com/game-r`（HTML 内嵌 `data-url` 指向真正构建根地址，如 `https://game.sweet-home-maid.com/r/7LCHDxB8msHV`）。版本目录 ID（`7LCHDxB8msHV`）随版本更新变化，`src/cocos.ts` 的 `CdnClient` 会自动从 `game-r` 壳页解析最新 `buildBase`，并读取 `src/settings.<hash>.json` 与 `assets/<Bundle>/config.<hash>.json` 获取各资源包的 hash 路径。
- 本适配所有资源均来自**公开静态 CDN**（`https://game.sweet-home-maid.com/r/<ver>/...`），**不需要 DMM 登录、Cookie 或 token**，也**没有 IP 区域限制**（实测直连 200）。资源本身**不加密**：`cc.TextAsset` 是 UTF-8 纯文本，图片为原生 JPEG/PNG，音频为原生 MP3，立绘为原生 Spine 3.8 JSON + atlas 文本 + PNG 纹理。

## 2. 资源清单与剧本

### 核心 Cocos Bundle（位于 `<buildBase>/assets/<Bundle>/`）

- `AdvStory`：`cc.TextAsset` 剧本原文，约 2400+ 篇（主线、角色好感度、卡面剧情等），文件名如 `story1000011`。
- `AdvConfig`：内含 `advConfig` JSON（`cc.TextAsset` 或 `cc.JsonAsset`），含 `castTable`（角色/立绘 ID `symbol`、`alias` 显示名候选、`animationTable[0].tracks` **默认姿态动作表**）与脚本相关配置。
- `AdvBg`：背景图（如 `Adv/Bg/Bg_0027_03` -> `cc.ImageAsset`）。
- `AdvStill<group>`（如 `AdvStillstill101001`）：CG 资源包。
  - `still.type === 'Image'`：静态 CG，逻辑路径如 `Card/card101001/still101001` 或 `Adv/Still/...`，直接对应图片资产。
  - `still.type === 'Spine'`：名字带 Spine，实际是**序列帧 CG**。对应的 `cc.JsonAsset`（如 `Adv/Still/still101001/101001`）含 `stillPathList`（同目录下的帧纹理名列表）和 `animation`（多个动画名如 `still_01`、`animation_01`，每个含 `duration` 与关键帧表 `keys: [{idx, time}]`，`idx` 是 `stillPathList` 下标）。`downloadStill` 把所有帧图下载到本地并在 `manifest.json` 生成 `{type:'sequence', frames, animations, defaultAnim}`。
- `Castcast<id>`：立绘包。包含 Spine 3.8 骨骼数据（`sp.SkeletonData` / JSON）、`.atlas`（以文本或 `cc.TextAsset`/`cc.Asset` 存在）与 PNG 贴图（`cc.ImageAsset` / `cc.Texture2D` 原始图片字节）。
- `Voice/...` 与 `Bgm/...`、`Se/...`：语音、BGM、音效，原生 MP3。

### Cocos 序列化注意事项

- Cocos bundle 内的 `config.<hash>.json` 提供 `paths`（uuid -> 资源逻辑路径与类型数组）、`uuids` 压缩 UUID（需 `decodeUuid` 展开为 36 位标准 UUID）。本地导入的 uuid 在 bundle 内文件名为 `<前2位>/<uuid>`（压缩或完整形式，取决于包配置，`src/cocos.ts` 与 `src/resources.ts` 已封装定位）。
- `sp.SkeletonData` 资产 JSON 里 `skeletonJson` 字段才是真正的 Spine 骨骼 JSON；贴图在 atlas 文本的 page 段。查看器把 `vendor/spine-3.8.js`（官方 Spine 3.8 runtime 裁剪打包，构建脚本 `tools/build-spine-runtime.mjs`）暴露为 `globalThis.Spine38`。
- **立绘默认姿态坑**：本作的 Spine 骨骼动画轨大多是**局部表情部件轨**（`eye/...`、`mouth/...` 等），直接 `setAnimation(0, ...)` 不会摆出完整站姿。官方 `AdvConfig.castTable[].animationTable[0].tracks` 给出了多轨道的默认组合（如 `body/...`、`arm/...` 等），库索引里作为 `defaultTracks` 下发给播放器，按轨道索引逐个 `setAnimation(trackIdx, anim, true)` 才能还原正常立绘。

## 3. 剧本指令与解析（`src/script.ts`）

剧本是纯文本自定义指令格式，每行以 `@@` / `@` 开头为指令，其它为台词/演出文本；含注释 `//` 与 BOM（`\uFEFF`）。

主要处理指令：

- `ShowCast` / `ShowCastMessage`（立绘登场与对话，位置/轨道槽位保留）
- `ShowMessage`（旁白/普通台词）
- `ShowBg` / `HideBg`（背景切换与状态延续）
- `ShowStill` / `HideStill` / `PlayStillAnimation`（静态/序列帧 CG 显示与切换动画）
- `PlayBgm` / `StopBgm` / `PlaySe`（BGM/音效；语音从 `$$` 绑定或消息字段提取）
- `FadeOutScreen` / `FadeInScreen`（黑幕转场；部分黑幕内换立绘属于正常脚本行为）
- `PlaySkit` 等微演出控制块：编译时剔除微指令，避免污染台词流。
- `compileScript` 输出 `StoryScript` JSON（`frames` 逐句携带 `bg`、`still`、`cast`/`slots`、`speaker`、`text`、`voice` 等，`refs` 汇总 `voices`/`stills` 供批量下载与媒体预取），`characterGroupForCast` 把 cast symbol 归组到角色目录 ID。

剧本标题提取 `parseStoryTitle` 优先取文件头注释里的 `タイトル「...」`（附带 `好感度Xパート` 后缀），其次 `「...」`，最后清理日期/制作标记后的注释行。

## 4. CLH 适配目录结构

- `game.json`：游戏注册信息（名称、本地端口/入口、目录项）。
- `seed/catalog.json.gz`：离线预置种子（由 `tools/build-seed.ts` 生成）。包含 `catalog.json`、`advconfig.json`、`source.json`、`master-bundles.json`、`library/index.json` 以及**全部 2422 篇已编译剧本 JSON**（约 7.0MB gz，解压约 100MB）。因此新用户初始化后立即拥有完整剧本目录和可读剧本，无需先跑全量剧本抓取。
- `src/`：
  - `cocos.ts`：CdnClient、bundle config 加载、压缩 UUID 解码、`Ccon`/序列化解析辅助。
  - `catalog.ts`：从 `AdvConfig` 构建 35 名角色目录 + 虚拟 `main` 主线目录（共 36 项，2422 篇剧本归属）。
  - `script.ts`：剧本解析、编译、标题提取。
  - `resources.ts`：`MediaStore`（并发池下载、本地磁盘缓存、`<root>/metadata/media-map.json` 持久映射），支持立绘模型、背景/静态 CG 图片、序列帧 CG、语音/BGM/SE 音频的按需解析与批量抓取。
  - `library.ts`：`buildLibraryIndex`（角色立绘 `defaultTracks`、已本地缓存的语音和静态 CG 索引、剧本索引）。
  - `collect.ts`：按角色与范围（`all`/`portraits`/`stories` 等）后台批量下载，维护 `<root>/state/shm-status.json`。
  - `index.ts` / `method-table.ts`：CLH 游戏适配入口 `createService` / `createDiscoveryService` / `extract` 与接口方法表，支持 `media-resolve`、立绘/模型下载、`collect` 与状态查询。
- `viewer/`：
  - `entry.ts` / `profile.ts`：CLH 角色页资料（立绘预览、换装切换、语音/CG/剧情页签）接入。
  - `spine-player.ts`：基于 `vendor/spine-3.8.js` 的 Spine canvas 渲染器（支持 atlas 多页纹理、默认多轨 `defaultTracks`、表情切换）。
  - `story-player.ts`：剧情播放器（背景层、静态 CG、序列帧 CG canvas 动画、立绘、语音/BGM/SE `<audio>` 播放、进度与对话框 UI）。
- `tools/`：`build-seed.ts`（离线/联网生成种子）、`build-spine-runtime.mjs`（打包 Spine 3.8 vendor 脚本）。
- 测试：`tests/sweethomemaid_r.test.ts`（脚本解析、编译去 Skit、多轨保留、标题解析、目录 ID 校验、种子体积校验、service 参数校验）。

## 5. 维护提示

- 若官方更新后旧 `buildBase` 失效，打开 `/games/sweethomemaid_r/api/media-resolve` 或任意故事时会由 `CdnClient` 自动从 `https://api.sweet-home-maid.com/game-r` 解析新的 `buildBase` 与 bundle hash；`source.json` 记录当前版本。
- 立绘/图片/音频按需懒加载：`media-resolve` 在首次请求某资源时从 CDN 下载并写入 `<root>/media/`（下载期间首次打开对应 CG 可能等数秒）。批量缓存用角色页“下载”按钮（走 `/api/collect` 后台任务，有 `.pack.lock` 防并发重复执行）。

## 2026-12-24 二轮修复记录（立绘倒立、资源列表空、序列帧 CG 画廊）
- **立绘倒立**：`@pixi-spine/runtime-3.8` 的 `computeWorldVertices` 返回 Pixi **Y-down** 世界坐标，canvas 绘制应为 `oy + y*k`（不能写成 `oy - y*k`）。
  - 角色页自动居中：`k = min(w*0.9/(maxX-minX), h*0.9/(maxY-minY))`，`oy = h*0.05 - b.minY*k`。
  - 剧本页立绘：`k = 0.5 * vis.scale * (h/750)`（`vis.scale` 已含 `horizontalCastScale=0.9`；Spine 骨骼世界坐标已含 root scale，勿再额外乘 0.5），`ox = (667 + pos[0] + basePos[0]) * (w/1334)`，`oy = (375 - (pos[1] + basePos[1])) * (h/750)`（Cocos Y-up 偏移转画布 Y-down）。
- **角色 `ロイズ`**：`Cast008` 别名 `['猫','ネコ','ロイズ']`，模型 `Adv/Cast/cast008001/neko_001` 是**一只猫**（根骨 scale=0.15，动画 `face_001..face_010`），立绘小是正常的。
- **语音/CG 列表为空**：`asset-map.json` 存的相对路径是 `media/...`，真实文件在 `<root>/library/media/...`，原 `existsUnderRoot` 直接 `join(root, rel)` 永远 false。现已兼容 `library/` 前缀与无前缀两种基准。
- **CG 画廊只放本地已下载文件**：`dynamicCg: false`；`collect` 在 `scope='cg'`/`'all'` 现在同时下载静态 CG 与 `Spine` 序列帧 CG，并用 `sharp` 给序列帧 CG 首帧生成 `cover_<hash>.jpg` 作为画廊封面（`cgcover` 映射，`Spine` 本体 manifest 仍存 `still` 映射供剧情内播放）。`main`（主线剧情虚拟角色）不计入「已保存角色」。
- 序列帧 CG 文件格式：`ShowStill` `fileType='Spine'` 实为 `cc.JsonAsset`（`stillPathList` + `animation` 的 `{idx,time}` 关键帧序列），非骨骼动画；`Image` 才是静态图。
