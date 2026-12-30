# 巨乳ファンタジー バーストX（Kyonyu Fantasy Burst X）适配说明

## 1. 资源来源、鉴权、IP 与加密
- DMM 页面 `https://play.games.dmm.co.jp/game/kyonyufantasyburstx` 仅为浏览器壳；实际 Unity WebGL 资源托管在 FunYour 公开 CDN：
  - CDN 根：`https://patch-ps8.funyoursjapan.pink/res_release/webgl/`
  - AssetBundle 清单：`webgl.bin`（自定义二进制清单，`op_manifest` 解出 `names` / `hashes` / `dependencies`，共 11,717 个 bundle）
  - Bundle URL：`<CDN_ROOT><bundleName>.bin`（如 `assets-dialogxml-jp-200101.bin`）
  - 主数据表容器：`https://patch-ps8.funyoursjapan.pink/res_release/1278/webgl.data`（65MB，`UnityWebData1.0` → `data.unity3d` → TextAsset XML）
- **无 Cookie / Token / 登录要求，中国大陆 IP 直连可达**。
- Python / curl 下载时需携带浏览器 `User-Agent`（`source.ts` 已内置 `Mozilla/5.0...`），否则 Cloudflare 会返回 403；Node `fetchModuleResource` 已带合规 UA。
- **资源零加密**：全部为标准未加密 `UnityFS` AssetBundle，UnityPy 直接读取 Sprite / Texture2D / TextAsset / AudioClip；音频为标准 AAC `.m4a`（`ftypmp42`，44.1kHz），UnityPy `.samples` 直出即可播放。
- 版本探测：CDN `res_release/js/init.js` 提供当前 `obj_ver`（当前资源目录为 `1278`）。

## 2. 剧本（未解锁可全量拉取，已全量内置种子）
- 剧本 bundle 共 **3,332 个**：`assets-dialogxml-jp-<id>`（主线/活动/羁绊/角色 H 回想）与 `assets-dialogxml-newjp-<id>`（活动大包等，可能含多个 TextAsset）。本适配不依赖账号解锁状态，直接拉取全部 bundle 中的 `dialog_text` XML 编译为内置剧本 JSON（含锁定 H 剧情全文日文台词、立绘、CG、动态 HCG、语音与音效 tag）。
- `<dialog_text>` 每行自包含指令（无 `dialog_show` 中间表），行顺序由 `id` → `next_id` 链驱动（`next_id=""` 结束）：
  - 属性：`text`、`name`、`hero_group_id`/`pic_face`/`pic_pos`（主槽）与 `hero_group_id2`/`pic_face2`/`pic_pos2`（副槽）、`pic_size`、`pic_action`（如 `立ち絵全消え`）、`cg`/`cg_pack`、`hcg_id`/`hcg_ani`/`hcg_loop`（`是/否`）、`background`/`background_pack`、`bgm`（`non` 或 `<tag>`/`<tag>#vol` 停止或换曲）、`voice_pack`/`voice`、`screen_effect`（画面震动、黑白幕溶暗等）。
  - 子标签：`<sound>`（一次性 SE，如 `se_514`、`se_5３８#0.4` 含全角数字需归一化）、`<bg_sound>`（环境循环音效，如 `se02_0002#0.2`，独立走 `bgSe` 播放器避免逐句重复触发）、`<back_voice>` / `<back_voice_pack>`（H 场景持续喘息人声 `bgv`）。
- `src/story.ts` `compileScript` 输出预编译 `frames`（含变化时的 `bg`/`cg`/`dcg`/`stands`/`bgm`/`bgv`/`bgSe` 快照字段与 `assets` 资源清单），播放器按索引前进/后退并在 `resolveFrameState` 回溯最近状态，支持任意跳转与台词回溯。
- 标题/分类/角色关联：
  - `story_hero`：`id` = `hero_group`，`dialog_id` = 剧本 key（bundle 后缀），`title` 如 `絆1：…`，`have_hcg="true"` 为 H 回想。
  - `story`：主线章节表，`dialog_id` 对应主线剧本。
  - `story_new`：`group_func="標題設定"/"章節設定"` 的 `<param>` 提供活动标题与章节剧本 ID 列表。

## 3. 立绘（body + 脸部补丁精确合成）
- `hero_group`：`id`（group id）、`pic_id`（立绘 bundle 后缀）、`name`、`voicer`、`face_x`/`face_y` 脸部锚点偏移。
- 立绘 bundle：`assets-bundles-merc-pic-<pic_id>`，内含 `body` Sprite（`m_Rect` 2048×2048，PPU≈85.3333）与 `'01'..'13'` 共 13 个表情脸部补丁（300×300，PPU=100）。
- **精确补丁坐标公式**（已在 Python `unity_export.py` `op_stand` 与前端 canvas 合成双重验证）：
  - 先用 `Sprite.m_RD.textureRectOffset`/`m_Rect` 把 `body` 还原到未裁剪矩形 `(W, H)`（实际裁切后画布约 727×732），比例 `s_scale = body_ppu / face_ppu ≈ 0.85333`。
  - 补丁左上角 `dx = round(W/2 + face_x*s_scale - nw/2)`，`dy = round(H/2 - face_y*s_scale - nh/2)`（**不要减 `body_x/body_y`**），贴片缩放至 `(nw, nh)`。
- `pic_face` 日文情绪名（`通常`/`微笑み`/`怒り・真剣`/`笑顔`/`驚き`/`焦り`/`照れ`/`悲しみ`/`激怒` 及 `特殊1..15`）通过 `hero_talk` 该角色的 `talk_type` → 众数 `talk_face` 映射精确推导（`computeEmotionMap`），`特殊N` 按补丁编号兜底。
- 导出产物（`library/media/stands/<gid>/`）：`body.webp`、13 张 `faces/<num>.webp`（及坐标 `meta.json`）、合成默认表情 `default.webp`（角色列表占位）与居中裁剪头像 `icon.webp`。

## 4. 静态 CG、背景与 Spine
- 静态 CG：`assets-bundles-background-hcg-<cg_pack>`（`cg_pack` 缺省取 `cg` tag 前 4 位），内部 Sprite 名即 `cg`（如 `200106001`），1600×900 导出 WebP（`op_sprites` 精确名匹配，找不到才回退最大贴图）。
- 背景：`assets-bundles-background-bg-<background_pack>`，Sprite 名如 `bg_1_01_02_005_1_00`。
- 动态 HCG：`assets-bundles-hcg-<hcg_id 小写>`（如 `hcg-2350_01a`），Spine **4.1.06** `.skel` + `.atlas` + 多张贴图 PNG（典型 1580×1020，动作名如 `act0`/`act0_1`/`act1`/`act1_1` 等）。前端使用 `@esotericsoftware/spine-pixi@4.1.56`（注意其构造函数签名是 `new Spine(skeletonData, options)`，且需手动设 `sp.sortableChildren = true` 否则立绘部件按创建顺序叠放），从骨架真实读取动作列表并优先匹配 `dcg.ani`（含前缀兜底）。
  - **官方马赛克层处理**：骨骼中含 `M/MM` 贴图槽位（如 `Chest01_Penis_M/MM`），官方客户端用专用马赛克 shader 对下层真图打码，直接由 Spine runtime 绘制会显示为黑色遮罩块。播放器在 `slotMeshFactory` 中对槽位名匹配 `_M/MM` 等规则的 `SlotMesh` 设 `renderable = false`，直接展示底层未打码贴图。
- **剧本内嵌制作备注**：部分 `text` 混有 `;※…` 作者注释与 `b312　部屋名` 场景名备注，`compileScript` 将其剥离到 `StoryFrame.note`（纯备注行不产生空台词帧，备注合并到下一帧；台词回溯同时展示 `note`）。
- **场景切换状态收敛**：官方剧本极少写 `cg="non"` / `hcg_id="non"`（DCG 跨数百行仅靠切 `hcg_ani` 切换动作，静态 CG 插叙只写一帧 `cg`）；因此约定「行内显式给出新 `background` 且与当前背景不同」时自动清空当前静态 CG 与动态 DCG，回到场景立绘状态，避免旧 CG/DCG 遮挡后续立绘。
- 动态立绘：`assets-bundles-merc-spinepic-*` 共 390 个，导出后由同一 Spine 播放器加载，从骨架读取实际动作名。

## 5. 音频（AAC m4a 直出）
- 剧情语音：`voice_pack`（`2001_H` → `voice-2001_h` 并回退 `voice-2001`；`K0001` 主角包 → `voice-k0001`）+ `voice` 属性（如 `sya1_1023`）。`hero_talk.talk_voice` 形如 `2001/K2001_0001` → `voice-2001` 包内 `K2001_0001`（`resolveVoice` 支持 `pack/clip` 形式）。角色页静态语音列表来自 `hero_talk` 表（无需拥有角色即可在线试听）。
- BGM：`assets-bundles-bgm-<tag小写>-mp3`（包名虽带 `-mp3` 后缀，内部 AudioClip 实际为标准 AAC `.m4a`）。
- SE：`assets-bundles-sound-dialog-<tag小写>-mp3`（通过 `metadata` 中的 SE 后缀索引匹配，回退精确后缀名）。

## 6. 构建与验证
- 内置种子重建：`npx tsx games/kyonyuburstx/tools/build-seed.ts` → 写入 `games/kyonyuburstx/seed/catalog.json.gz`（含 `metadata/catalog.json`、`groups.json`、`bundles.json`、`spine-models.json`、`library/index.json` 与全部 `library/stories/*.json`），首次打开 `/games/kyonyuburstx/` 由宿主 `initializeGameData` 自动恢复，未解锁剧本立即可播；媒体素材在用户浏览角色或剧情时按 `/api/media-resolve` 从 CDN 按需拉取、解析并落盘到 `library/media/` 缓存。
- Python 依赖：`requirements.txt`（`UnityPy==1.25.4`、`Pillow`），可通过 `npm run setup:python -- kyonyuburstx` 安装到 `.tools/python/kyonyuburstx`（`src/unity.ts` 自动探测该 venv 或系统 `python`）。
- 测试：`node --import tsx --test tests/kyonyuburstx.test.ts`；前端打包：`node --import tsx tools/build-viewer.ts`。
