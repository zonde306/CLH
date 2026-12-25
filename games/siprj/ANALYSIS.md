# STELLAR IDOL PROJECT（シプジェイ / `siprj_x_569724`）适配与更新参考

> 供后续版本更新、资源排错、功能扩展的 agent 阅读。最后验证版本：`v2.14.0_b07fb96baaab37ba6b2cb29f514b3655`（Unity `2022.3.44f1`，WebGL + Addressables + Cubism 5 Live2D）。

---

## 1. 一句话结论（鉴权 / IP / 加密）

| 项目 | 结论 | 实测证据 |
|---|---|---|
| 剧本（含未解锁） | **无需登录鉴权，可全量拉取未解锁剧本** | 伪造 `sid='bogus', token='bogus'` 调 `Galge/getAdvData` 对 `is_unlocked=false` 的剧集返回完整 `AdvScript`（仅 `episode_type=2` 直播评论类非 ADV 条目返回空串） |
| 剧集目录 / 主数据 | **无需登录鉴权** | `TheaterRoom/getCategories` 等列表接口匿名返回全部页分类（含未解锁剧集的 `adv_id`）；`Title/getMst` 匿名返回 86 张已解密主数据表 |
| 静态资源（立绘/背景/CG/L2D/语音/BGM） | **无需鉴权、无 Cookie/Referer 要求** | `cdn.app.siprj.com` 直接匿名 GET 200 |
| CDN / API 地域 IP 限制 | **未发现限制** | 本机中国大陆出口 IP（`116.253.0.93`）直连 CDN 与 API 均正常；API 全量拉取建议控制并发（`sync.ts` 默认并发 4），脚本同步已做限速 |
| 加密难度 | **极低，全部已离线复现** | API 仅固定 KEY/IV 的 AES-128-CBC + MessagePack；UnityFS bundle 仅外层前缀填充（偏移 24 处 8B BE 长度 `L` = 末尾内嵌 UnityFS 字节数）；剧本本身为 UTF-8 明文台本 |

**关键避坑接口**：`Episode/get`（按 `episode_id` 取剧本）**会校验用户解锁状态**（未解锁返回 `result_code=1, body='エラーが発生しました'`）。绝对不要用它拉全量剧情！正确做法是用列表接口拿每个剧集（含未解锁）的 `adv_id`，再调 `Galge/getAdvData { adv_id }`。

---

## 2. 域名、版本号（`APP_RV`）与抓版本号方法

- 游戏入口：`https://play.games.dmm.co.jp/game/siprj_x_569724`（DMM GAMES，GeePlus 开发）。
- API：`POST https://prod.app.siprj.com/i.php`（表单 `application/x-www-form-urlencoded`，字段 `p`, `c`, `f`）。
- CDN WebGL 根：
  `https://cdn.app.siprj.com/<APP_RV>/Addressables/WebGL/`
  其中 `APP_RV` 形如 `v2.14.0_b07fb96baaab37ba6b2cb29f514b3655`（`v主.次.补丁_<构建hash>`）。
  默认值与 API 固定 AES KEY/IV、URL 盐在 `src/constants.ts`（`APP_RV`, `CDN_WEBGL_ROOT`, `BUNDLE_SALT`, `API_AES_KEY_B64`, `API_AES_IV_B64`）。

### 游戏版本更新后如何拿到新 `APP_RV`
用浏览器打开游戏（能进标题画面即可，无需登录我们的工具），F12 Console 执行：
```js
(performance.getEntriesByType('resource').map(e => e.name)
  .map(u => /https:\/\/cdn\.app\.siprj\.com\/(v[^/]+)\/Addressables/.exec(u))
  .find(Boolean) || [])[1]
```
如果页面已刷新过导致 performance 条目被清，改用下面这段拦截下一次 bundle 请求：
```js
// 或直接在网络面板过滤 cdn.app.siprj.com，看任意请求路径第一段 vX.Y.Z_<hash>
```
拿到新 `APP_RV` 后无需改代码，直接运行（见第 6 节更新流程）：
```bash
node --import tsx games/siprj/tools/refresh-bundles.ts "v2.XX.0_<hash>"
```
它会写入 `parsed-data/siprj/metadata/runtime-config.json`（`appRv`, `appV`, `cdnWebglRoot`, `catalogUrl`），之后后端启动和同步都会自动加载它（`applyRuntimeConfig`），`packRequest` 里的 `app_rv`/`app_v` 与 `SiprjSource.ensureBundle` 的 CDN 下载根都会自动切换到新版本。

---

## 3. API 加密与协议（`src/crypto.ts`, `src/api.ts`）

### 3.1 加密参数
- 算法：`AES-128-CBC`（PKCS7 padding）。
- KEY（base64）：`dxVAV9m1wG2YY/GUiPmSHA==`（16B）
- IV（base64）：`A1C3PyrC3EqOFDie97WijQ==`（16B）
- 内层序列化：MessagePack（npm `@msgpack/msgpack`）。

### 3.2 请求格式
`packRequest(c, f, extra)` 生成对象：
```
{ c: '<控制器>', f: '<方法>', sid: 'bogus', token: 'bogus', dtype: 'WebGL',
  app_v: appRvToAppV(appRv), app_rv: appRv, npf: '1', ...extra }
```
→ MessagePack 编码 → AES 加密 → base64 作为 `p`，表单提交 `p=...&c=...&f=...`。

### 3.3 响应格式（`unpackResponse`）
响应体是 msgpack（或 msgpack 数组流 `decodeMulti`）：
- 若解出对象含字符串字段 `.p`：取 `base64` 解码 → AES 解密 → 再 msgpack 解码得到真正业务对象（含 `result_code` 等字段）。业务成功标志为 `result_code === 0`。
- 否则解出的对象本身就是业务数据。

### 3.4 已验证可用的匿名接口（均 `result_code=0`）
| 接口 `c` / `f` | 参数 | 返回要点 |
|---|---|---|
| `Title` / `getMst` | 无 | 返回 86 张已解密的 MasterData 表（角色名/CV/数值表等；剧本标题、分类标题关联用本地缓存的 `metadata/master.json` 等） |
| `TheaterRoom` / `getCategories` | `{ page_id: 1..7 }` | 每页返回 `{ category: [...] }` 或分页数组（详见 `src/sync.ts`），**7 页合计约 234 个分类**，含主线、活动、角色信赖、Memory、Galge、信赖度奖励等。注意 `getStoryCategories` 只回已解锁分类，不要用 |
| `TheaterRoom` / `getStoryEpisodeDetails`、`getEpisodeDetails`、`getEventEpisodeDetails`、`getMemoryEpisodesInCategory`、`getGalgeEpisodeDetails` | `{ category_id }` | 分类下剧集数组，每条含 `episode_id`、`adv_id`、`is_unlocked`、标题、开放日期、`episode_type` 等（不同方法返回字段名略异，`sync.ts` 的 `collectEpisodeIds` 统一提取 `adv_id` 及 `level_up_adv_id`） |
| `Galge` / `getGalgeTopData` | 无 | 返回 `MstGalge` 等 Galge 主数据（章节列表） |
| `Galge` / `getAdvData` | `{ adv_id: '<数字字符串或数字>' }` | **`AdvScript` 字段为完整 UTF-8 剧本文本**（单篇约 2KB~66KB）。未解锁也能拿；`episode_type=2`（直播评论等非 ADV）返回空串，属正常 |

MasterData 在本地也有一份 `MstUnitStatusBase` 数值表 bundle（`EncryptUtil.DecryptFile`：异或+AES），但常规角色/剧情列表都不依赖它，因为 `Title/getMst` 已直接给解密后的表。

---

## 4. Addressables 目录与 Bundle 下载/解包

### 4.1 资源 key 与 Bundle 映射（`python/parse_catalog.py`）
- 线上目录二进制：`${CDN_WEBGL_ROOT}catalog_<主.次.补丁>.bin`（例如 `catalog_2.14.0.bin`，约 15MB，magic `0x0DE38942`）。对应的轻量哈希文件是 `${CDN_WEBGL_ROOT}catalog_<主.次.补丁>.hash`（**不是** `.bin.hash`，内容是 32 位 hex 字符串）。
- `python/parse_catalog.py` 是**纯标准库**的 Addressables 2.x 二进制目录解析器（无需 UnityPy）：
  - header `<12I>`，`keys_off = h[2]`，`kcount = u32(keys_off - 4) // 8`。
  - key 记录位于 `keys_off + 8*i`，两个 u32 `(koff, lso)`：`koff` 指向字符串池（`u32(oid)` + 2B 分隔符 `u16(oid+4)` + `rstr` 长度前缀字符串）；`lso` 指向「u32 计数前缀 + u32 位置偏移数组」。
  - 位置结构（loc）：`pk, iid, provider, dep`（见代码 `loc(lo)`）。bundle 位置自身 `pk` 形如 `<32hex>.bundle`（部分 provider 的 `iid` 首段或 `.bundle` 也是）；资源位置（`BundledAssetProvider`）`iid='a'`，其依赖列表 `dep` 指向若干 bundle loc 偏移，需读取 `dep` 指向的 `u32` 数组（每个元素也是一个 loc 偏移 `bo`）收集对应 `.bundle` 名。
  - 输出：纯 JSON `{ "<资源key>": ["<hash>.bundle", ...] }`。当前版本共 **99,771 个 key**（已验证与初始逆向结果 99,771/99,771 完全一致）。

### 4.2 Bundle 下载 URL（无扩展名）
对 bundle 文件名 `bn`（如 `abcd....bundle`）：
```
urlHash64 = SHA256_HEX(utf8(bn + '+' + BUNDLE_SALT))
url = `${cdnWebglRoot}${urlHash64}`     // 无 .bundle 后缀，直接就是 UnityFS 裸文件
```
`BUNDLE_SALT = '4ee2a4fb96258c7a9f4b430d8b2715fe'`。下载后用 `isValidBundleFile` 校验大小和剥离后的 `UnityFS` magic，落盘到 `parsed-data/siprj/cache/bundles/<bn>`（`SiprjSource.ensureBundle`，并发默认 6，带重试和 in-flight 去重）。

### 4.3 外层填充剥离（`python/export_assets.py` 的 `strip_unityfs`）
下载的文件**不是以 `UnityFS` 开头**的（有随机前缀填充）：
1. 从字节偏移 **24** 处读 **8 字节大端无符号整数 `L`**。
2. 取文件末尾 `L` 字节：`raw[len(raw)-L:]`，即完整未加密 `UnityFS` 文件。
3. 用 UnityPy 读取前必须设：
   ```python
   UnityPy.config.FALLBACK_UNITY_VERSION = '2022.3.44f1'
   ```
   （内嵌 Unity 版本字符串被写成了 `0.0.0`，不设 fallback 会解析失败。）

### 4.4 资产导出（`python/export_assets.py`，支持单次 batch 与常驻 `serve` 模式）
`src/source.ts` 用常驻 Python 子进程池（`PythonWorker`，stdin/stdout 每行一个 JSON 请求/响应）并发解析 bundle，避免重复 `UnityPy.load`。
- **图片**（`kind='image'`，立绘 PNG / 背景 / CG）：在 bundle 的 `Texture2D`/`Sprite` 中取目标名，`sprite.image`/`img` 导出 PNG 到 `library/media/`。
- **音频**（`kind='audio'`）：取 `AudioClip.samples` 最大字节块**原样落盘**（不转码）：`OggS`→`.ogg`，`ftyp`（AAC MP4）→`.m4a`，`RIFF`→`.wav`，其余兜底 `.m4a`。浏览器 `<audio>` 原生均可播放。
- **Live2D 模型**（`kind='l2d'`，key 形如 `UnitLive2D/...prefab` 或 `UnitStill/live2d_anim_trust_...prefab`）：
  - 游戏使用 **Live2D Cubism 5** 的 Unity 自定义序列化（`CubismModel` 等自定义 MonoBehaviour，通过 typetree / 字段递归解析），不是单个 `.model3.json` 文件。
  - 脚本在 bundle 中找 `.model3.json` / `model3` JSON 描述及 `Moc` 引用，提取原始 `.moc3` 字节（在 typetree 的 bytes/list 字段中）、纹理 PNG、动作 `.motion3.json` 字节、表情 `.exp3.json` 字节，重组成标准 Cubism Web 模型目录到 `library/live2d/<stem>/`。
  - 生成的 `<stem>.model3.json` 包含标准 `FileReferences`（`Moc`, `Textures`, `Motions`, `Expressions`），并**额外写入自定义字段 `SiprjMotions`（`{label, group, index, file}` 数组）与 `SiprjExpressions`（`{name, label, index}` 数组）**，方便前端下拉框直接列出中文/日文动作名并按索引播放（ Cubism `Group` 名如 `Idle`/loop 等保留在 motions 项的 `group`）。
  - 立绘 L2D 模型 prefab key 共约 **120 个**（`UnitLive2D` 下 2,950 个 key 中其余是 `.moc3`、`expressions/*.exp3.asset`、`fadeMotionList.asset` 等子资产）。角色动态 CG（`UnitStill/live2d_anim_trust_<code>_<n>/...prefab`）同样走这个导出器。

---

## 5. 剧本格式、解析与播放器（`shared/script-parser.ts`, `viewer/story-player.ts`）

### 5.1 原始剧本结构（`AdvScript`）
明文 UTF-8，分节标记：
- `---Setup`（或 `[load ...]` 任意位置）：预加载声明
  - `[load chara name=<别名> src=UnitLive2D/...prefab]`（`.png` 则静态立绘）
  - `[load bg name=<别名> src=Bg/...png]`
  - `[load bgm name=<别名> src=Sound/BGM/...ogg]`
  - `[load se name=<别名> src=Sound/SE/...ogg]`
  - `[load voice name=<说话人> part=<part_id> src=Sound/AdvVoice/<part_id>.ogg]` → 汇总进 `setup.voiceByPart[part_id] = { src, name }`
- `---Main`：演出与台词
  - `[focus <说话人名> alias=<显示名或$PLAYER_NICKNAME> windowChange=2]` 或 `[focus]`（切换说话人，`[focus]` 空参数=旁白）
  - 纯文本行：台词或叙述文本（含富文本标签 `<size=..>`、`>`、`\n` 转义、`<ruby>` 类标记，`cleanTextFragments` 清洗为纯文本 + HTML 两份）
  - `[w]` 等待点击（`[w][c]` 等待后清屏）、`[we]`、`[c]`（清屏）
  - 资源指令（常见 `method`）：
    - `bg`: `set`, `fadeIn`, `move`（参数 `name`, `src`, `pos`/`to`/`from`, `alpha`/`opacity`, `scale`, `time`, `color`）
    - `chara`: `set`, `fadeIn`, `fadeOut`, `unload`/`remove`, `move`, `jump`, `emotion`, `setParam`, `unsetParam`, `addParam`, `mulParam`（Live2D 参数覆盖，按 `l2d.paramMethod` 处理；`name` 对应 `setup.chara` 别名，若 `src` 是 `.png` 走静态 Sprite，`.prefab` 走 L2D）
    - `voice`: `play`（按 `src` 或 `part`→`voiceByPart` 找音频），`stop`
    - `bgm` / `se`: `play` / `stop` / `fadeOut`（参数 `volume`, `isLoop`）
    - `curtain`: `open` / `close`（黑幕/白幕转场），`transColor`（纯色幕布过渡）
    - `particle`：粒子/闪光叠层特效（`applyParticle`）
    - `screen show/hide name=window`、`tap_guard on/off`：隐藏/显示对话框或屏蔽点击（玩家 UI 保持可点击以免卡死）
  - **少量脚本含分支**：全库 1,359 篇中约 35 篇含 `[select]` / `[if]` / `goto` / `$answer`（主主要是 Galge 好感度选项或问答）。当前播放器按 `compileScript` 的顺序线性推进可见分支块（能完整看到剧本文字与立绘，不做分支跳转 UI）。全库**无视频资源**（唯一 `OpeningMovie.prefab` 只在新手教程引用，不属剧情演出）。

### 5.2 编译与资源引用
- `compileScript(raw)` → `{ setup, steps, sayIndices? }`，`steps[i]` 含该步执行的 `cmds` 和可选 `say: { speaker, alias, name, text, html }`。
- `tokenizeLine(line)`：提取 `[tag k=v positional ...]`，支持引号包裹含空格的参数值（原始线上脚本本身不使用双引号，`name` 直接无引号书写）。
- `extractScriptAssets(raw)`：提取剧本引用的图片/模型/音频 key 列表，供 `collect.ts` 与按需解析使用。
- 剧情步进 `seekPosition(nextPos, instant)`：正向逐 `applyStep` 执行命令；后退或跨步跳跃（`instant=true`）时先 `resetStageForReplay()` 再从第 0 步静默回放到目标 `say`（不回放 BGM/语音，只恢复最后一曲 BGM），目标句语音在 `showSay` 里统一触发播放（**不要**在 `applyCmd('voice')` 直接播完又让 `showSay` 开头 `pause()`，这是早期踩过的语音不播 bug；过期异步加载用 `voiceSeq` 令牌丢弃）。

### 5.3 Live2D 渲染栈
- 使用项目内已封装的 Cubism Web SDK / PIXI 加载器（`games/siprj/dist` / `viewer/vendor` 构建产物，`tools/build-viewer.ts` 用 esbuild 打包 `viewer/entry.ts` → `games/siprj/dist/viewer.js`）。
- 修改了 `viewer/` 下任何 `.ts` / `.css` 后必须重新构建 viewer：
  ```bash
  node --import tsx -e "import { buildViewer } from './tools/build-viewer.ts'; buildViewer({ shell: false, ids: ['siprj'] });"
  ```
  （不带 `shell: false` 也可，只重打包 siprj viewer。）
- `viewer/entry.ts` 通过 `globalThis.CharacterVault.register('siprj', { ...profile, Player, storyHostId: 'siprj-story-reader', storyEngine: () => 'siprj', createStoryPlayer })` 注册到宿主壳层。宿主演示契约：
  - `Player.load(skeletonItem, { animation, assetRoot: '<base>library/' })`：传入的 `skeletonItem` 必须是 `m.skeletons` 里的对象（含 `prefabKey` / `file`），`assetRoot` 指向 `library/`。
  - 角色页 `portraits` 项通过 `model` 字段关联 `skeletons` 中对应 L2D 立绘；静态立绘/CG 直接给 `file` 相对路径。
  - 语音页只展示本地已有 `file` 的 `voices` 项（角色语音量大，默认不预下载，按需或批量收集后出现在列表）。

---

## 6. 代码结构与更新操作手册（Update Runbook）

### 6.1 目录结构
```
games/siprj/
  game.json                   # 游戏元信息（id: siprj）
  requirements.txt            # Python 依赖（UnityPy、Pillow 等；运行 npm run setup:python -- siprj 安装）
  data/bundles.json.gz        # 内置的初始 Addressables key→bundle 映射（99,771 keys，当本地无 metadata/bundles.json 时兜底）
  seed/catalog.json.gz        # 内置目录种子（含全量 1,359 篇编译前原始剧本 + 角色/剧集元数据，开箱即播无需联网同步）
  ANALYSIS.md                 # 本文档
  python/
    parse_catalog.py          # 纯 stdlib 解析 Addressables 2.x catalog 二进制 → {key: [bundleName]}
    export_assets.py          # UnityPy 资产导出 worker（strip_unityfs / 图片 / 音频 / Cubism5 L2D 重组）
  src/
    constants.ts              # APP_RV, CDN 根, BUNDLE_SALT, API AES KEY/IV, 分类/页配置
    crypto.ts                 # AES-128-CBC、packRequest、unpackResponse、运行时 APP_RV 覆盖
    api.ts                    # HTTP POST i.php 客户端（带重试、超时、result_code 校验）
    bundle-refresh.ts         # refreshBundleMap（按 .hash 增量更新 catalog→bundles.json + runtime-config.json）、applyRuntimeConfig
    source.ts                 # SiprjSource（ensureBundle、resolve/resolveMany、本地缓存查找）、getBundleMap(root)、Python worker 池
    script / catalog.ts       # MasterData/列表元数据 → 角色、立绘、静态CG、动态CG skeletons、剧集映射、library/index.json 构建
    sync.ts                   # syncFullCatalog（全量拉分类/剧集 adv_id + Galge/getAdvData 剧本文本，增量跳过已有剧情）
    collect.ts                # 批量收集角色立绘/静态CG/L2D动态CG/语音后台任务
    index.ts                  # 宿主服务接口 createService / createDiscoveryService（HTTP API 路由）
  shared/
    script-parser.ts          # tokenizeLine / compileScript / extractScriptAssets（前后端共享纯函数）
  viewer/
    profile.ts                # 角色页 tab/文案/feature 配置（requiresCompleteStories:false, discovery:true）
    character-content.ts      # catalogCharacters、roleContent（portraits/cg/voices/stories/motions 关联）
    story-player.ts           # 剧情阅读器（PIXI 舞台、L2D/立绘/背景/特效、语音+口型同步、BGM/SE、回想/跳转/自动/语速）
    live2d-player.ts          # L2DInstance + Player（动作/表情切换、ParamMouthOpenY 口型、命中区域）
    entry.ts, styles.css      # 打包入口与样式
  tools/
    build-viewer.ts           # （项目共用 tools/build-viewer.ts 调用的构建逻辑）
    repack-seed.ts            # 把 parsed-data/siprj 的目录+全量剧情重新打包进 seed/catalog.json.gz
    refresh-bundles.ts        # CLI：拉新 APP_RV 的 catalog 并更新 bundles.json 和 runtime-config.json
tests/siprj.test.ts           # node:test 离线测试（AES 协议、脚本解析、bundle map、种子完整性、Python 语法）
```

### 6.2 内置 HTTP API 路由（挂在 `/games/siprj/` 下）
- `GET /games/siprj/api/status`：收集/同步状态与本地统计。
- `GET /games/siprj/api/media-resolve?k=image|audio|l2d&u=<资源key>`：按需下载并导出单个资源，返回 `{ ok:true, file, ... }`（前端播放器和按需模型加载直接调用，通常 10~60s 首次导出大 L2D，之后毫秒级命中缓存）。
- `GET /games/siprj/api/media-resolve?items=<JSON数组[{kind,key}]>`：批量解析（≤60 个）。
- `POST /games/siprj/api/collect`：body `{ ids: [...角色id], scope: 'all'|'portraits'|'cg'|'motions'|'voices' }`，后台批量下载角色资源。
- `POST /games/siprj/api/rebuild-index`（或 `/api/library`）：重新扫描本地已下载文件并重建 `library/index.json`。
- 目录同步（对应 profile 的 `discoveryLabel: '更新剧情目录'`）：由宿主 discovery 服务触发 `POST .../discover`（具体挂载前缀看 `app/server.ts`），内部调 `syncFullCatalog`。

### 6.3 游戏版本更新后的标准更新步骤（给后续 agent）
1. **获取新 `APP_RV`**：按第 2 节浏览器 Console 一行代码拿到形如 `v2.15.0_<hex>` 的字符串。
2. **更新 Addressables 映射与 CDN 根**：
   ```bash
   node --import tsx games/siprj/tools/refresh-bundles.ts "v2.15.0_<hex>" "F:/projects/CLH/parsed-data/siprj"
   ```
   - 生成/更新 `parsed-data/siprj/metadata/bundles.json`、`runtime-config.json`、`catalog_<ver>.bin`。
   - 如果以后内置兜底映射也要随版本升级，可用新生成的 `metadata/bundles.json` 覆盖重新 gzip 到 `games/siprj/data/bundles.json.gz`（非必须，因为本地 `metadata/bundles.json` 优先级更高）。
3. **拉新剧本与更新主数据（不需要用户 session token）**：
   - 在 CLH 页面进入 `siprj` 游戏，点「更新剧情目录」（或对应 discovery 按钮）。内部会先 `applyRuntimeConfig` + `refreshBundleMap`（`.hash` 没变约 1 秒跳过），再增量拉取 `TheaterRoom` 各分类下新增的 `adv_id` 的 `AdvScript` 并更新 `metadata/catalog-meta.json`。
   - 若角色/语音/立绘主数据表（`MstChara` 等）结构有变化，检查 `src/catalog.ts` 的字段映射。
4. **重新打种子包（可选，想让新玩家开箱即玩新剧情时执行）**：
   ```bash
   node --import tsx -e "import { writeSeedFromStaging } from './games/siprj/tools/repack-seed.ts'; writeSeedFromStaging('parsed-data/siprj'); process.exit(0);"
   ```
   确认输出 gz 体积远小于宿主初始化预算（当前全量 1,359 篇剧本约 41MB 原文 → **3.8MB gz**，非常宽裕）。
5. **校验**：
   ```bash
   npx tsc --noEmit
   npm test
   ```
   - 浏览器端快速冒烟（参考已有测试 Chrome CDP 9333）：
     打开 `http://127.0.0.1:<port>/games/siprj/`，角色页立绘 canvas 非空、静态 CG `img.naturalWidth===1920`、动态 CG 切换 `#motion-tab-N` 动作下拉框有选项，剧情打开后 `__siprjSP`（StoryPlayer 实例调试引用）`advance()` 后 `voiceAudio.paused===false` 且 `bgmAudio.paused===false`，无未捕获异常。

---

## 7. 已知边界与注意事项

- **角色语音文件体积与数量**：`res.voices` 全库登记约 1.6 万条，单角色最多 ~1,000 条（剧情语音 `Sound/AdvVoice/*.ogg` 全库约 26,646 个 key）。默认不随种子全量下载音频，语音列表显示本地已下载部分；剧情内用到的语音由 `playVoiceKey` → `/api/media-resolve?k=audio&u=...` 按需自动拉取并缓存到 `library/media/`。
- **中文系统磁盘路径与 git-bash `/tmp` 坑**：Windows 下 Node 不要写 `/tmp/...`（会被 MSYS 转成 `D:\ProgramFiles\Git\tmp\...`），用 `os.tmpdir()` 或 `C:/Users/<user>/AppData/Local/Temp/...`；动态 `import()` Windows 路径要写 `file:///F:/...`（裸盘符 `F:/...` 在 ESM `import()` 会抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`）。
- **本机 Python**：`source.ts` 的 `pythonPath()` 会依次找 `SIPRJ_PYTHON`/`VAULT_PYTHON` 环境变量、仓库 `.tools/python/<env>/...` 虚拟环境，以及系统 `python`（需 `import UnityPy, PIL` 可用）。`parse_catalog.py` 只用标准库，任意 Python 3 都能跑。
- **不要覆盖用户本机配置**：`install-python.cmd`、`start.cmd` 里若有用户的 `PYTHON_LIB`/代理设置属于本机环境改动，更新代码时不要擅自重置。

## 壳层适配与剧情细节补充（2026-12-25）
- **`portraits[].phase` 必须全局/角色内唯一且为合法 DOM ID 片段**：壳层 `app/viewer/app-source.ts` 用 `phase` 生成按钮 id（`portrait-form-${phase}`）并用 `portraits.find(p => p.phase === phase)` 定位选中形态。若多个形态 `phase` 重复，页签 id 冲突且点击永远切回第一个。`src/catalog.ts` 使用服装编号生成（`l2d-001001` / `static-001002`）并以 `usedPhases` 去重。
- **立绘 Player 不要污染动态 CG 动作下拉框**：`live2d-player.ts` 的 `syncMotionCatalog` 仅当 `Player` 容器位于 `#inline-motion-preview` 或 `#motion-dialog` 内时才同步对应的 `<select>`，避免鉴赏页立绘加载晚到时覆盖动态 CG 的动作列表。
- **剧本名牌与切り込み CG**：`[focus <对象名> alias=<角色名>]` 中 `alias` 才是说话人显示名（`say.name` 已处理 `$PLAYER_NICKNAME` → `主人公`，`story-player.ts` 优先用 `say.name`；不应用切り込み物体名覆盖）。Memory 卡片的动态 CG（`UnitStill/live2d_anim_memory_<id>`）在剧情里对应的是**静态切り込み图** `MemoryStill/still_memory_<id>/still_memory_<id>.png`（`[load chara ...]` + `[chara ... method=set/move]`），剧情脚本基本不直接播放 `UnitStill` Live2D prefab。
