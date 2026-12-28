# 殲滅の機甲姫R：フロンティア (senmetsu_kikor) 适配记录

## 结论
- 游戏为 DMM 网页版 H5 塔防，非 LLM 对话游戏；剧情是 13 篇角色回想（含未解锁/ R18），采用 Live2D + 背景 + 语音 + BGM + 动态影像演出。
- 全部静态资源与剧本都在公开 CDN `https://h.cgg4game.com/games/townDefense/`，无需 DMM Cookie/账号/Referer。
- CDN 有地域限制（中国大陆 IP 返回 403 `denied by region block`）；通过海外 SOCKS5 代理可匿名 200 下载。Range 请求可用。
- 资源未加密：配置为 ZIP 内明文 JSON，Live2D `.moc3`/`.model3.json`、JPEG、MP4、MP3 均为标准格式；Laya `.sk` 为未加密私有二进制（仅转场用，播放器用淡入淡出替代）。
- 游戏平台区分：DMM 使用非 `_R` 版本，Nutaku 使用 `_R` 无修正版本；本适配优先使用公开 CDN 上的 `_R` 资源，缺失的 3 张背景回退到非 R 版本。

## 数据来源
- `version-*.json`：22,824 条逻辑路径到带哈希 CDN 路径的映射。
- `config-*.tfcfg`（ZIP，362 个明文 JSON 表）：`movieConfig` 2,431 行、`hRoleConfig` 13 行、`HeroConfig`、`photoConfig` 7 行、`videoConfig` 9 行。
- `Language_jp-*.tfcfg`：18,622 条 `[id, zh, jp]` 文本，剧本全部文本可解析。
- `movieConfig` 全部 2,431 行（含 `shopStatus=0` 未解锁回想）在静态配置中；服务端只下发解锁状态，不参与剧情文本下发。

## 适配实现
- `tools/build_seed.mjs`：从原始表生成 14 张角色/合集卡片（13 位机甲姫 + `main` 剧情与画廊）、13 篇剧本（2,393 行）、77 段语音引用、404 项资源清单和 `seed/catalog.json.gz`。
- `tools/download_assets.mjs`：按 `state/asset-plan.json` 通过代理下载全部 404 项媒体到 `library/media/`，原子写入，支持跳过已存在文件。
- `viewer/player.ts`：统一播放器，支持 Live2D（PIXI + Cubism 4）、静态图片、MP4 视频。
- `viewer/story-player.ts`：剧情播放器，支持背景、全身立绘、Live2D、语音/BGM、自动/快进、回顾、隐藏界面、日文/中文切换、进度记忆。
- `viewer/profile.ts` / `entry.ts`：接入 CLH 角色库壳（目录、收藏、路由、角色页、剧情、语音）。
- `viewer/styles.css`：独立深色阅读器样式。
- `tools/e2e.mjs`：CDP 端到端测试（12 项，含截图）。

## 验证
- `npx tsc --noEmit`：0 错误。
- `npm test`：147/147 通过（新增 `tests/senmetsu_kikor.test.ts` 3 项）。
- `node --import tsx games/senmetsu_kikor/tools/e2e.mjs`：12/12 通过，0 JS 异常、0 console.error；截图在 `parsed-data/senmetsu_kikor-e2e-shots/`。

## 注意
- 媒体文件位于 `parsed-data/senmetsu_kikor/library/media/`（93 MiB，404 个文件），未打包进种子；在全新 dataRoot 下需先运行 `node games/senmetsu_kikor/tools/download_assets.mjs`（脚本默认使用 `socks5h://127.0.0.1:1080`，可用 `SENMETSU_PROXY` 覆盖）。
- `src/index.ts` 的 `/api/collect` 目前只校验本地资源完整性并返回状态，不执行远程下载。
