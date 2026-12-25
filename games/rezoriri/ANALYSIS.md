# レゾナンスリリウム（Resonance Lilium）适配说明

## 1. 资源来源与鉴权
- DMM 页面：`https://play.games.dmm.co.jp/game/rezoriri_x_359675`（浏览器壳），实际 H5 资源托管在 FunYour 公开 CDN：
  - CDN 根：`https://rezoriri.funyoursjapan.pink/prod/res/webgl/`
  - AssetBundle 清单：`webgl.bin`（自定义二进制清单，Python 解析得 `names` / `hashes` / `dependencies`）
  - 主数据表包：`Build/WebGL_X.data`（`UnityWebData1.0` 容器，含 `data.unity3d` → TextAsset XML）
  - Bundle URL：`<CDN_ROOT><encodeURIComponent(bundleName)>.bin`
- **无需任何 Cookie / Token / 登录**，中国大陆 IP 直连可达，无地域限制，bundle 未加密（标准 UnityFS，UnityPy 直接解包）。

## 2. 剧本（未解锁可全量拉取）
- 所有剧本 bundle 名为 `assets-dialogxml-jp-<id>`（`id` 如 `10001`、`202101`），共 **264 篇**（即当前全部已发布的日文剧本）。
- 每个 bundle 含两个 TextAsset：`dialog_show` 与 `dialog_text`，均为 UTF-8 XML。
  - `<dialog_show id="1" method="InsertDialog" parameter1=... parameter21=.../>`：`id` 是**节拍序号**（一个剧本内多行共享同一 beat `id`）。行序以 XML 文档顺序为准（同 beat 内先立绘/背景/音效，后文本）。
  - `<dialog_text id="...">`（或 `text` 属性）存实际台词文本；`InsertDialog` 通过 `parameter4` 引用文本 id。
- 标题/分类关联：
  - `story_new.xml`：`group_func="章節設定"` 的 `<param>`（10 个位置参数）提供主线章节标题；注意 `param[4]` 很多是旧版 6 位 ID（如 `100010`），需结合 `stage_site_1.xml` 的 `before_dialog`（实际已发布的 `10001` 等 ID）映射主线标题。
  - `story_hero.xml`：`id` 是 `hero_group`，`dialog_id` 是剧本 bundle 后缀，`title` 如 `絆1：…`，`have_hcg="true"` 为 H 回想剧情（共 41 个角色组、125 篇羁绊剧情）。
  - `hero_interact.xml`：`init_dialog` / `h_dialog` 提供交流剧情。
- 剧本解析器：`src/story.ts` `compileStory()` 输出按「帧」预编译的 `StoryFrame[]`（含完整舞台快照 `StageSnap`：背景、BGM、背景人声、立绘列表、动态 CG 及动作、幕布、天气、闪光/震动/特效），播放器只需按索引前进/后退并渲染快照即可支持任意跳转与台词回溯。

## 3. 立绘（分层拼合）
- 角色主表 `hero_group.xml`：`id`（group id）与 `pic_id`（立绘 bundle id）通常相同（少数换装角色不同），另有 `pic_order="P/W/B/E/O"` 与 `body_x/body_y/face_x/face_y/weapon_x/...` 偏移。
- 立绘 bundle：`assets-bundles-hero-pic-<picId>`，内部是分层 `Sprite`（身体、脸、武器、使魔、其他部件），不同 face 资产命名 `face01`、`face02`…。
- `python/unity_export.py` 的 `portrait` 操作把同一角色的所有表情差分统一画在 **1600×1600 画布**（锚点 `(800,900)`），裁出**共同外接矩形** `(ox,oy,width,height)`，因此前端换脸时所有层像素完美对齐，不会跳动。
- 立绘返回 `{file, faces: {faceXX: {file, width, height}}, faceList, ox, oy, width, height}`。

## 4. 背景与 CG
- 剧本 `InsertBackground` 参数如 `DialogBackground/<folder>/<sprite>` 或 `CG/<id>/<sprite>`：
  - `DialogBackground/<folder>/...` → bundle `assets-bundles-background-dialogbackground-<folder 小写>`，Sprite `<sprite>`（约 1640×1000）。
  - `CG/<id>/...` → bundle `assets-bundles-background-cg-<id 小写>`。
- HCG 缩略图 bundle：`assets-bundles-icon-hcgicon-{2,3,4,5,7,8,9}`，Sprite 名为 6 位 HCG 编号（如 `202101`）。

## 5. 动态 CG（Spine 4.2）
- 剧本 `InsertDynamicCG`：`parameter1` 是 HCG id（4 位如 `2029`，6 位如 `202101`，或带连字符如 `2077-1`），`parameter2` 是动作名（`act1` / `fp1` 等），`parameter3` 速度，`parameter4` 循环。
- Bundle 名 `assets-bundles-hcg-<id>`（共 45 个），部分骨架在依赖 bundle（如 `hero-spinepic-*`）中，`resolve('spine', cgId)` 会按依赖链自动查找并导出 `.skel` + `.atlas` + PNG 贴图。
- 前端使用 `@esotericsoftware/spine-pixi-v7`（Spine 4.2 runtime）+ PIXI v7 实时渲染，动作下拉与切动作（`DynamicCGChangeAction`）实时生效。

## 6. 语音 / BGM / SE
- 语音 tag 形如 `<grp>/<stem>`（如 `202161/202161006`）。语音/音效 Bundle 在 `assets-bundles-voice-<grp>`、`assets-dialogvoice-<grp>` 或 `assets-<slash-to-dash-lower>-mp3` 中。
- 包内音频为 CRI ADX（`.acb` / `.awb` 或 HCA 流），由 `python/unity_export.py` 的 `audio_extract_all`（调用仓库内置 CRI 解码工具链）整包解码为 `.m4a` 并缓存到 `cache/audio/<bundleSlug>/`，再硬链接到 `library/media/voice|bgm|se/`。解码一次后同组语音秒播。

## 7. 更新目录
- 浏览器点击「更新目录」调用 `POST /api/discover`（后台任务 `syncCatalog`）：重拉 `webgl.bin` 与 `WebGL_X.data`，重新下载/编译所有 `assets-dialogxml-jp-*` 剧本并刷新 `metadata/bundles.json`、`library/index.json` 和 `library/stories/*.json`。
- 重建种子与默认目录：`node --import tsx games/rezoriri/tools/build-seed.ts`（输出 `games/rezoriri/seed/catalog.json.gz` 并填充 `parsed-data/rezoriri/`）。

## 8. 离线测试
- `tests/rezoriri.test.ts`：覆盖 XML 清洗、剧本编译器（表情速记、心声/旁白、HCG 动作保持、BGM/SE/立绘）、目录与角色关联、种子恢复与 HTTP 服务路由。运行 `node --import tsx --test tests/rezoriri.test.ts`。


## 实施验收记录（2026-12-26）

- 数据规模：121 个角色/NPC 立绘组（另附 `main` 剧情总览入口），264 篇完整内置剧本（主线 137 / 羁绊 125 / 互动 2 等），其中 62 篇带完整语音（共 1900+ 条对话语音 tag，与 62 个 `assets-dialogvoice-*` bundle 一一对应），动态 HCG 骨骼全部可本地/按需导出。
- 测试：`npx tsc --noEmit` 0 错误；`npm test` 68/68 通过（含新增 `tests/rezoriri.test.ts` 4 项）。
- Chrome CDP 实测（宿主 `127.0.0.1:8787`）：
  - 角色页立绘差分切换（底部差分按钮与页签均可切换）通过；语音列表 41 条点击即播（m4a 正常解码播放）。
  - 动态 CG Spine 内嵌预览与弹窗预览 WebGL 画布均正常渲染（`act1`~`act9` 动作可切换）。
  - 剧情播放器实测：文本、说话人、立绘（表情差分/位置/淡入）、背景图、剧情内动态 CG Spine（含动作切换）、语音/BGM 循环/SE/环境音、回溯（103 条记录）、自动播放、正常关闭均无 JS 错误。
  - 角色页 UI「下载语音」按钮端到端跑通并落盘更新 `library/index.json`。
- 已知官方数据情况：剧本引用的 `2022/10007038` 在官方 `assets-dialogvoice-2022` 中不存在（相邻编号 10007035/10007039 存在），属官方未发布/撤下的单条语音，文本正常显示、无语音播放；3 个仅含 `elf` 宠物部件的组（501501/501502/501503）已按可用部件导出立绘与头像。
