# ソウルメイデンR（Soul Maiden R / soulmaidenr）适配分析

## 1. 鉴权、IP 限制与加密结论

- **完全无需登录或鉴权**：核心资产与全部剧本均来自公开 CDN `https://h.cgg4game.com/games/soulrdmm/StreamingAssets/Bundles/`。不需要 DMM Cookie、游戏 token，也不依赖任何业务 API，因此**未解锁剧情（含全部 R18 角色剧情、主线、活动番外）都能按包拉取**。
- **CDN 边缘节点 IP 限制（非鉴权）**：从中国大陆直连域名默认命中的边缘节点会返回 **HTTP 403**（约 1.4s）。指定非大陆边缘 IP（Akamai `128.1.157.37`–`128.1.157.42` 等，`EDGE_IPS`）通过本地 HTTP CONNECT 代理连接目标 IP、TLS SNI 保持 `h.cgg4game.com` 即稳定返回 200。
  - `src/source.ts` `fetchCdn()` 采用混合策略：先尝试直连一次（境外/非封锁网络直接成功）；若 403 或超时则缓存直连不可用 10 分钟，后续直接走 `EDGE_IPS` + `DEFAULT_PROXY`（默认 `http://127.0.0.1:11080`，可用环境变量 `SOULMAIDEN_PROXY` 覆盖）。
- **资源未加密**：AssetBundle 为标准 UnityFS（Unity 2021 系），CSV 为纯 UTF-8 CSV（带 `[ff0000]`、`\\n`、`[NAME]` 等脚本标记，由 `catalog.ts` `cleanText` 清洗）。无 AssetBundle 自定义加密、无剧本 AES。

## 2. 数据规模与内置种子

- `src/config.ts`：`VERSIONS_URL` 指向 `versions1797833478717.json`，从中解析 GameBuild 与 HGameBuild 清单及 CSV 包地址。
- 两清单的 bundle `id` 都从 0 开始会冲突，`src/catalog.ts` `buildRuntimeIndexFromManifests` 已做命名空间隔离；运行期索引缓存于 `metadata/soulmaidenr-index.json`（运行时根目录下）与 `src/asset-index.ts`。
- 角色按 `card_name`（`CD_nm_*` 语言 key）聚合不同皮肤卡（如 1018/1019/1092 同属卡米拉），得到 **67 位角色 + 主线/活动 2 个合集 = 69 个目录项**；立绘形态展开为 19+ 个 phase（动态 Live2D、动态 Spine、静态半身立绘混合），并挂接 R18 动态模型到 `motions`（动态 CG 页签）。
- **种子 `seed/catalog.json.gz`（约 1.6MB）**：`{ version: 1, game: 'soulmaidenr', files }`，包含 `library/index.json`、289 篇完整剧本 JSON（`library/stories/*.json`）、`metadata/catalog.json` 等（全部为宿主的合法白名单路径）。共内置 **22,645 句正文**，首次启动无需任何收集即可阅读全部剧情。

## 3. 模型、图片与音频解包

统一由 `src/unity.ts` 维护持久 Python worker 池（Python 解释器路径与 dotabyss 一致，脚本 `python/unity_export.py`，基于 UnityPy）处理：

- **Live2D（Cubism 4）**：位于 `L2D_*` prefab 包中，从序列化对象提取 `.moc3`（或内嵌 moc3 数据）、纹理 PNG、动作（`.motion3.json` 或将 Unity `.anim` 曲线转换为 `.motion3.json`）与表情，生成 `model3.json`。前端使用 `pixi-live2d-display-advanced/cubism4` + `viewer/vendor/live2dcubismcore.min.js`（`/vendor/` 由宿主直接映射到 `viewer/vendor/`）。
- **Spine 4.1**：`SP_*` / 动态卡面包内含 Spine `4.1.24` `.skel` 二进制 + `.atlas` TextAsset + 页 Texture2D。导出 PNG 页、`.skel`、`.atlas` 与 `_done.json`（含动画名列表）。前端用仓库已有的 `@esotericsoftware/spine-pixi`（spine-core 4.1.56）渲染。
- **图标与静态图**：角色头像来自 `allatlas_heroicon*_atlas` 图集（`ensureStaticMedia` 后台只补缺头像，不预抽大图）；半身立绘（`CardHalfBody/...`）与卡面背景（`CardBg/...`）在 `AllTexture` 等 bundle 内按名导出 PNG/JPG。
- **音频**：语音（`cv`/`role_*`/`dialog_*`）多为 AAC 编码 AudioClip，UnityPy `samples` 直接导出 `.m4a`（部分 `.ogg`/`.wav` 原样导出），浏览器原生 `<audio>` 可播并支持拖动。

### Spine 渲染两处关键坑（`viewer/spine41.ts` 已修复）

1. **空行被吞导致多页合并成一页**：原写法 `.replace(/[\r\n]+/g, '\n')` 会把 Spine `TextureAtlas` 用来分隔 page 的空行删掉，导致第 2–4 页变成第 1 页里的 region、`size:` 字段覆盖宽高。已改为只把 `\r\n`/`\r` 归一为 `\n`。
2. **页头 `size` 与真实 PNG 尺寸不一致导致 UV 错乱**：`.atlas` 页头写的是 `size: 2048,2048`（末页 `202,202`），而 Unity Texture2D 导出 PNG 实际是 `1024x1024`（末页 `256x256`，`maxTextureSize` 缩图 + POT 对齐）。spine-core 4.1.56 `MeshAttachment.updateRegion()` 同时用 `region.u`（基于 `page.width`）与 `region.offsetX / textureWidth`（基于 `texture.getImage().width` 实际像素宽）计算 UV，尺度混用造成花屏/散块。
   - 修复：贴图加载后按 `sx = imgW / page.width`、`sy = imgH / page.height` 缩放该页所有 region 的像素字段（`x,y,width,height,offsetX,offsetY,originalWidth,originalHeight` 取整），令 `page.width/height` 等于实际 PNG 尺寸，并重算 `u,v,u2,v2`（处理 `degrees === 90`）。立绘、动态 CG 与 ADV 立绘槽共用此函数，一处修复全链路生效。

## 4. 后端接口与懒加载

`src/index.ts`（`createService` / `extract` / `initializeData`）：

- `GET /api/status`：读取 `state/soulmaidenr-status.json`，若 `running` 但 pid 已死且 pack lock 空闲则报告 `interrupted`。
- `GET /api/media-resolve?k=model|image|cg|audio&u=...`：返回 JSON（模型返回 `{ kind:'l2d', model3, animations }` 或 `{ kind:'spine', skel, atlas, pages }`；图/音频返回 `{ kind:'file', file }`），路径均相对 `library/`。
- `GET /api/media/(image|image-h|audio)/<token>`：**二进制响应**（带正确 MIME、`Accept-Ranges: bytes` 与 206 支持），供 `<img>` / `<audio>` 直接请求。用途是未跑 `collect` 的全新种子库也能立即看静态立绘/CG、听角色语音。
  - 因为壳拼接资源地址是 `l.path + "library/" + e.split("/").map(encodeURIComponent).join("/")`（不能带 `?`，`?` 会被编码进文件名），`profile.ts` `roleContent` 把静态项的 `file` 写成 `../api/media/<kind>/<encodeURIComponent(u)>`。浏览器将 `library/../api/...` 规范化为 `/games/soulmaidenr/api/media/...`，服务端对路径段做两次 `decodeURIComponent` 还原 `u`，落盘缓存后回传字节。
- `POST /api/collect`：`{ id, scope }`（scope 支持 `all/portraits/motions/cg/stories/voices` 等），抢 `acquirePackLock` 成功返回 202 后台执行，进度原子落盘，前台轮询 `/api/status`。
- `src/unity.ts` `runWorker` 会把 `files` / `mainFile` / `outDir` / `outFile` 全部 `path.resolve` 成绝对路径再发给 worker（worker `cwd` 是 `python/` 目录，直接发项目相对路径会导致读写错位置）。
- `source.ts` 的 `slugToken` 仅用于非安全文件命名散列（SHA-256 前 8 位 + 可读前缀）。

## 5. 前端实现要点

- `viewer/entry.ts`：顶层同步 `CharacterVault.register('soulmaidenr', { ...profile, createStoryPlayer })`。
- `viewer/profile.ts`：
  - `features` 必须开 `sections: true`、`presentation/portrait/staticCg/dynamicCg/motions/stories/voices: true`，`hideRoleRarity: true`。
  - 壳 `renderRole` 会调用 `l.profile.portraitStatus(character)`，未实现会直接抛错中断整个角色页渲染——必须提供。
  - `storyEngine: () => 'soulmaidenr'`，`createStoryPlayer` 在 `entry.ts` 绑定 `SoulMaidenStoryPlayer`。
- `viewer/player.ts`（`SoulMaidenPlayer`）：同时服务立绘页签（`host` 为 `.portrait-motion`）与动态 CG 内联/弹窗舞台。暴露 `load(model, { animation, assetRoot })`、`setAnimation(name, loop)`、`animations`、`currentAnim`、`l2d`、`sp`，并在 `host.__soulPlayer` 挂载自身（`destroy()` 时清理）。
  - 布局注意：`viewer/styles.css` 中 `#role-portrait-motion` 必须带 `.portrait-motion` 同权重覆盖为 `position:absolute; inset:0 0 34px; width:auto; height:auto; min-height:0`。若写 `position:relative; height:...`，在壳 flex 容器 `align-items:center` 下宽度会塌缩成 0，壳 `Ie()` 因 `!n.width` 永不加载模型。
- `viewer/story-player.ts`（`SoulMaidenStoryPlayer`）：ADV 播放器，支持 4 个立绘槽位（`l/m/r/o`）混合 Spine/Live2D/静态图、背景图淡入、BGM 循环、语音同步、音效、自动播放、上一句/下一句/从头播放/下拉跳句、全屏与关闭销毁清理。
- 壳肖像加载器 `Ie()` 有视口与可见性守卫（`document.hidden`、`n.width`、`n.top < innerHeight+120`、`!dialog[open]`），E2E Chrome 必须加 `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding` 并 `Page.bringToFront()`，否则窗口被其它窗口遮挡时立绘不会启动。

## 6. 验证命令

```bash
npx tsc --noEmit
npm test                        # 135/135 通过（含 tests/soulmaidenr.test.ts）
node --import tsx -e "const { buildViewer } = require('./tools/build-viewer.ts'); console.log(buildViewer({ ids: ['soulmaidenr'], shell: false }))"
node games/soulmaidenr/tools/e2e.mjs   # 16/16 通过，0 JS 异常，0 console.error
```

E2E 覆盖：目录与 67 头像加载、Live2D 立绘、Spine 立绘、静态半身立绘、Spine 动态 CG 内联与动作切换、Live2D R18 动态 CG 与动作切换、放大鉴赏弹窗、静态 CG 画廊与弹窗、角色语音播放、普通 ADV（背景+Spine 立绘+BGM）、R18 ADV、剧情配音播放、未预下载角色的静态立绘/静态 CG/语音懒加载、多图层动态 CG 合成、ADV 全屏 H 动态 CG 铺满视口、0 未捕获异常（共 18/18 通过）。

## 多图层动态模型与 ADV 全屏场景修复（2026-12-27）

- **多图层场景**：`card_data.csv` 的 `live2d` / `live2d_DMM` 中 `|` 或 `||` 分隔的一组 token 是**同一个场景的多图层**而非多个独立模型（`_B`/`_BB` 是背景层、`_F` 是前景层、其余为主层）。之前拆成独立条目导致纯背景（如 `SP_YeLianna_SiFu_B_DMM#H`，无人物、仅 `idle`）单独出现在鉴赏列表里。
  - `src/catalog.ts` `buildSceneLayers` 按场景分组输出 `layers: [{ u, role }]`（自底向上 `bg -> main -> fg`），去重并记录 `u` 为主层 token；`src/collect.ts` 会一并导出场景全部图层。
  - `viewer/player.ts` 将多层模型合成到同一 `sceneRoot`（全部在 `(0,0)` 对齐），按非前景层 bounds 整体缩放居中，动作切换作用于主层，背景/前景继续循环。
- **ADV 全屏 H 动态 CG**：剧本 slot `o`（非 `_Dialog`）或 `L2D_H_*`/`SP_H_*` token 属于全屏场景模型，`viewer/story-player.ts` 对 `scene` 槽采用 `Math.max(w/b.width, h/b.height)` cover 铺满视口并居中、恒 `alpha=1`，且不再在 `layout()` 中调用 `setToSetupPose()` 打断动画。
- 同步重建了 `parsed-data/soulmaidenr/library/index.json` 与 `seed/catalog.json.gz`。
