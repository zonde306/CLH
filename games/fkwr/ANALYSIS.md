# fkwr — 騎士と翼のフロンティアR（DMM / fkwr）

## 结论

- **无需鉴权**：游戏全部资源与剧本均在公开 CDN `https://fkwjp-cdn.ingame.jp/` 上，匿名直连可拉取；内嵌配置表 `h5_config_ingame.bin` / `h5_armature_ingame.bin` 直接放在 WebGL 构建目录中。
- **未解锁剧本可拉取**：20 篇 R18 回想（`R18Movie` 803 行 / 795 句 / 32,072 字符）全部明文在内嵌表中，客户端未做任何加密或锁表。
- **无 IP 限制**：直连即可，无地域封锁、无 Cookie / Referer 校验。
- **无加密**：配置表为裸 DEFLATE（自研序列化，字段为明文），剧本/图片/音频/DragonBones 均为标准格式；仅有 CDN 音频文件名大小写差异需按表内大小写原样请求。

## 数据源

| 内容 | 来源 | 位置 |
| --- | --- | --- |
| 角色 / 剧本 / 立绘索引 | `h5_config_ingame.bin`（内嵌表 `R18NPC` / `R18Movie` / `R18Sound` 等） | 构建目录 `/WebGL/.../InGame/` |
| DragonBones 骨骼 JSON | `h5_armature_ingame.bin` 内 `R18.NPC1..20_ske` / `_tex` | 同上 |
| 立绘 PNG | `Image/CutImage_tiny/R18/NPC{n}.png`（与 `R18/renwu/A{n}_01.png` 同图，640×680 RGBA） | CDN |
| 头像 | `Image/CutImage_tiny/Hero/BossIcon/100{...}.png` | CDN |
| CG | `Image/CutImage_tiny/R18/renwu/A{n}_{xx}.png`（58 张唯一） | CDN |
| 背景 | `Image/CutImage_tiny/R18/beijing/*.png`（72 张，1011×673 不透明） | CDN |
| 表情音效 | `Sound/SceneMusic/R18/expression/A{n}_{01..03}.mp3`（NPC1–20 共 60 段；21–28 表内有行但 CDN 404，已排除） | CDN |
| 回想音轨 | `Sound/SceneMusic/R18/A{n}_{yy}.MP3`（301 段） | CDN |
| DragonBones 贴图 | `Image/CutImage_tiny/Armature/R18/NPC{n}_tex.png`（20 张） | CDN |

## 数据规模

- 角色 28（NPC1–28），其中 1–20 有动态立绘（DragonBones 5.5，armature `Armature`，动作 `daijibiaoqing` / `speak1` / `speak2` / `speak3`）、R18 回想与 3 段表情音效；21–28 仅有静态立绘 + 图标，无回想（表内只有 1 行 `～おわり～` 占位），其 `R18Expression` 行缺少 H5 字段且 CDN 上对应 mp3 全部 404。
- 回想 20 篇，每篇 26–52 句，共 795 句。
- 资产清单 607 项（40 项骨骼 JSON 由内嵌表提取；567 项远程下载），全部就绪后 `/api/status` 为 `ready`。
- 种子 `games/fkwr/seed/catalog.json.gz` 约 53 KB，只含索引 / 剧本 / 资产清单，不含媒体二进制。

## 运行

```bash
# 1. 重新生成种子（读取 parsed-data/fkwr/state/source/h5_*.bin，需先由调查/采集脚本准备）
node games/fkwr/tools/build_seed.mjs

# 2. 下载媒体（curl --noproxy '*'，可续跑，已存在非空文件跳过）
node games/fkwr/tools/download_assets.mjs

# 3. 构建 viewer
node --import tsx -e "const { buildViewer } = require('./tools/build-viewer.ts'); console.log(buildViewer({ ids: ['fkwr'], shell: false }))"

# 4. 测试
node --import tsx --test tests/fkwr.test.ts
node --import tsx games/fkwr/tools/e2e.mjs   # 截图输出到 parsed-data/fkwr-e2e-shots/
```

## 适配要点

- **壳**：`games/fkwr/viewer/profile.ts` 注册 `fkwr` profile，`features.sections: true` 才有页签；`features.dynamicCg: true` 避免壳用 `combinedCg()` 隐藏静态 CG 画廊；`missingStoryMessage` / `missingCgMessage` 定制文案。
- **DragonBones 播放器**：`games/fkwr/viewer/player.ts`，`pixi.js` 7 + `@md5crypt/dragonbones-pixi` 的 `PixiFactory.factory` / `WorldClock`；**必须在首行 `import '@pixi/unsafe-eval';`**——CLH 的 CSP（`script-src 'self' 'wasm-unsafe-eval'`，无 `unsafe-eval`）会拦截 PIXI 7 ShaderSystem 里的 `new Function`，导致真实浏览器里立绘/动态 CG 全部加载失败（CDP 自动化因 eval 豁免会掩盖此问题）；贴图手动 `BaseTexture`，`parseDragonBonesData` / `parseTextureAtlasData` 后 `buildArmatureDisplay`；手动 RAF：`clock.advanceTime(dt)` + `app.render()`（`autoStart:false`, `preserveDrawingBuffer:true`）；按 `getLocalBounds()` 居中缩放；`host.__fkwPlayer` 便于调试与 E2E。
- **剧情播放器**：`games/fkwr/viewer/story-player.ts`，`.fkw-reader-root`；bg / figure 用 `<img>` 懒切换；音轨单 `Audio` loop，`sound` 为空沿用上一非空，**`figure` 不做沿用：`front_res` 为空即隐藏立绘**（进入 CG 场景行时必须隐藏立绘，否则会叠在场景 CG 上；795 行中 242 行有立绘）；`title` 非空即说话人，否则按 `名字+「台词」` 解析或回落女主名；回顾、自动、快进、纯净模式、进度记录同其它游戏。
- **剧本角色归属**：`R18Movie` 中每行角色按 `NPC{n}` 归档为 `story-n`，角色页「回想」页签按 `character` 过滤。
- **E2E 注意**：`games/fkwr/tools/e2e.mjs` 通过 CDP `Runtime.evaluate` 读取像素/截图，禁止用 CDP eval 调用 `app.render()` 来"点亮" WebGL（会绕过 CSP 掩盖 PIXI 渲染故障）；截图在 `parsed-data/fkwr-e2e-shots/`。
- **拉取角色列表（discovery）**：`games/fkwr/src/discovery.ts` + `features.discovery: true`（`discoveryIds: false`，弹窗只显示一个「开始拉取角色列表」按钮）。POST `/api/discover` 后后台依次：① 用 `fetchResource` 下载最新 `https://fkwjp-cdn.ingame.jp/Develop/Config/h5_config_ingame.bin` 与 `h5_armature_ingame.bin`（失败自动回滚源表）；② 子进程跑 `tools/build_seed.mjs`（`FWKR_DATA_ROOT=root`，非默认 root 时 `FWKR_SEED_FILE=skip` 不改仓库种子）；③ 子进程跑 `tools/download_assets.mjs` 补齐缺失媒体（进度解析其 stderr `progress x/y`）；④ 把 `type:'catalog'` 状态写入 `state/collect-status.json`，`/api/status` 优先返回该状态（含 `addedIds/added/stats/targetAssets/missingAssets`），前端完成后自动 `loadLibrary()` 刷新目录。`/api/status` 若发现 running 但 `state/pack.lock` 不忙会报 interrupted。测试见 `tests/fkwr.test.ts` 第 4 项（硬链接本地 media + mock 表下载）。
- **已知限制**：NPC21–28 无回想、无骨骼、无音效（游戏本身如此，CDN 仅提供静态立绘与图标）；CG 为静态 2D 图无动态 Spine；音轨循环播放无淡入淡出。
