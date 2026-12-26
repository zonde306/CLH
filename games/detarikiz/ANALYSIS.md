# でたりきZX（DETARIKI Z）适配分析（2026-12-26）

## 1. 基本结论

- 官方页：`https://play.games.dmm.co.jp/game/detarikiz`，Unity WebGL 全 **3D** 游戏（角色、场景、H 演出全部为实时 3D，非 Spine/2D CG）。
- 资源 CDN：`https://detarikiz.cdn.dmmgames.com/assets2022/WebGL/`。
- **资源鉴权**：CDN 全部资源（模型、贴图、动作、场景、音频、剧本 Bundle、Master 主数据）**完全匿名公开，无需 DMM 登录、Token、Cookie 或 Referer**。
- **IP 限制**：实测中国大陆直连（无代理）与本地代理 `18788` 均可正常 HTTP `200` / `206` 拉取，无地域 IP 封锁。
- **加密与难度**：
  - UnityFS Bundle 本身未加密（标准 UnityFS 压缩包，UnityPy 可直接读取）；支持 HTTP Range 分段并发下载。
  - 剧本文本（剧本 Bundle 内的 TextAsset）内容是 **Base64(AES-256-CBC/PKCS7(UTF8 文本))**，硬编码密钥在客户端 IL2CPP/wasm 内可静态提取：
    - `KEY = b'ywT%BrcZXp,,hN&jjj/K*INgXqmD1es+'`（32 字节）
    - `IV  = b'u%10.7IHgI$U_C)|'`（16 字节）
  - 解密难度极低（固定对称密钥，与账号无关），因此**未解锁的主线/好感/H/惊喜剧本同样可以 100% 拉取并解密**。

## 2. 路径与数据规则

- 逻辑路径 -> CDN Bundle 相对路径（`src/constants.ts` `assetRel`）：
  全小写，保留最后一个 `/` 之前的目录前缀，文件名中的 `/` 替换为 `_`，并拼接 `?ver=<filelist hash>`（版本表 `seed_data/filelist.json` 内值，可选但建议带）。
  - 身体包：`Chara/Parts/Body/body538_0_0` -> `chara/parts/body/chara_parts_body_body538_0_0`
  - 头/发/五官贴图包：`Chara/Parts/Head/head111`（内含 `@face111`、`@hair111` 及全部脸/发/眼贴图）
  - 服装文本 `Costume/CostumeData/costume_<key>`（`cset` 制表符分隔文本，给出 `body` / `face` / `hair` / `tex` / 饰品等）
  - 动作包：`Chara/Motion/Human/<motion>.anim` -> `chara/motion/human/chara_motion_human_<motion>.anim`；BlueMan 专属动作在子目录 `Chara/Motion/Human/BlueMan/<motion>.anim`（`rig=blue` 用 BlueMan 参考骨架 `bodyblue3_0_0` 采样导出），普通 `h_xxx` 动作 `Human/` 下对两种骨架均可取
  - 房间包：`Room/room<num>` -> `room/room_room<num>`
  - 音频包：`Sound/Voice/<voiceKey>`、`Sound/Bgm/<name>`（UnityFS 内 AudioClip 为 AAC，经 `python/unity_export.py` 导出 `.m4a` 浏览器原生播放）
- 主数据：官方业务 API 信封含 AES/RijndaelManaged 层，但 Master 主表与剧本 Bundle 均可从公开资源清单/地址直接获取。`character_episodes` 表（`master_4`，4,724 行）含 `title`、`required_level`、`scenario_path`、`type`；主线 `master_126`（90 行）；其余 surprise / H / 活动 / 触摸剧本由 535 个剧本 Bundle 全量解出（共 56,926 个 TextAsset，解密后纯文本 53.5MB）。
- 内置剧本编译后共 **6,124 篇**（主线全章节、好感剧情 episode、H 场景与 loop、惊喜与活动剧情、本地脚本库未被 master 引用的额外剧本；剔除无文本的空壳脚本），其中包含大量玩家尚未解锁的章节与 H 剧情。所有剧本直接打进宿主种子 `seed/catalog.json.gz`（`version: 1, game: 'detarikiz', files` 结构，键符合宿主 `initializeGameData` 正则；gunzip 后约 **118.3MiB < 128MiB 宿主上限**，gzip 后约 **11.19MB**）。

## 3. 3D 渲染实现

- `src/model3d.ts`（`ModelBuilder`）+ `python/unity_export.py`（UnityPy 持久 worker 池，unref + exit 回收）：
  - 从身体包读 SkinnedMesh 与参考骨骼，把 `@face<s>`、`@hair<s>` 与饰品 prefab 挂到同一 `Head` 骨骼坐标系下（实测各包 `Head` 世界矩阵完全一致），合并输出单个 GLB（含 26 个 MorphTarget，显式写入 `extras.targetNames` 供 Three GLTFLoader 生成 `morphTargetDictionary`）。
  - 服装贴图按材质名规则匹配（`M_face<s>`/`eyeL`/`eyeR`/`hair` 等），Alpha 混合材质标记 `BLEND`；采用 `KHR_materials_unlit` + 原贴图保留动画原画色彩。GLB 缓存版本 `v7|char|`：身体/脸部件优先 `strictRoot` 精确 prefab 匹配避免混入同包未激活变体；房间剔除 `m_light01`/`add` 灯光辉光面片；BlueMan 材质使用对应编号贴图（`bodyblue` 模型段与 `bodyblue<TEX>_0_0` 贴图段分离解析）；饰品纹理包路径按 `<accDir>/<base>_texture/<assetRel(accBundle)末段>_texture_<sub>` 推导兜底（`Source.findAccTextureRel`）。
  - 动作从 `AnimationClip` 曲线采样为 JSON `tracks`（`node`/`path`/`times`/`values`），前端转为 `THREE.AnimationClip` 播放并 crossfade；本地磁盘缓存生成的 GLB 与动作 JSON。
- `viewer/model-viewer.ts`：
  - Three.js `WebGLRenderer`（`preserveDrawingBuffer: true`、alpha 透明背景）+ `OrbitControls` 自跑渲染循环。
  - **关键坑**：宿主页面 CSP `connect-src 'self'` 会拦截 `ImageBitmapLoader` 内部的 `fetch('blob:...')` 导致 `THREE.GLTFLoader: Couldn't load texture blob:...` 全贴图丢失。已在 `GLTFLoader.register` 插件中把 `parser.textureLoader` 换成 DOM `<img>` 的 `THREE.TextureLoader`（走 `img-src blob:` 白名单），彻底解决且 0 console error。
  - 表情通过 26 个 morphTargetInfluences 按 `seed_data/facials.json.gz` 组合（每角色数十个官方表情 key，如 `normal`、`smile`、`ecstacy` 等）驱动，并叠加周期自然眨眼。
- `viewer/story-player.ts`：
  - 1280×720 舞台：WebGL 透明画布在上层，3D 房间（`k=room`）加载成功后作为背景，失败回退 2D `bg` 图片；房间跟随 `stage.bgp/bge` 应用 Unity 位置/欧拉角变换并受 `stage.bgv` 控制显隐；多槽位角色根据 `stage.slots` 的 `cos` / `p` / `e` / `sc` / `ms` / `f` / `m` / `v` 加载模型、摆放位置与 Unity 相机（精确四元数相似变换 `MIRROR_X` 处理左右手系转换），BlueMan 男性模型支持 `male`（`uniq` 模型）与 `ch` 槽位 `cos='blue:<tex>'` 两种形态，各自按对应动作与 `blue` rig 播放；加载角标在模型加载成功或失败后均会关闭（不会永久卡在「正在加载」）。
- **CSL 宏解释器（`python/story_compiler.py`）**：内置官方 webcommon 宏表 `seed_data/webcommon_macros.json.gz`（64,752 个宏，`@MotionWait`/`@MotionReset`/`@ScenarioCosLoad`/`@BlueMan`/`@ChBlueMan/*`/`synchromotion`/`@Visible`/`@VisibleOff`/`@FaceLow`/`@ChTalk` 等均按官方宏体展开执行）。支持 `#if/#elif/#else/#endif` 分支（多分支按 `【選択肢：...】` 并列输出）、`#include`、变量 `$argN/$numN/$valueN/$localN/$return/$state` 代入、上下文状态机（`ch`/`uniq`/`bg`/`camera`）：`mo` 只设动作不强行显示 `uniq` 男模（只有 `set`/`visible`/`fade` 才改变 `male.v`）；`MotionReset` 不重置当前动作；`costume <cid> <suf>` 直接映射 `cs_by_id`；裸 `cset` 非 BlueMan 规格动态合成 key `cset_<md5>` 并写入故事 `costumes` 与 `seed_data/inline_csets.json`（运行时 `Source.fetchCset` 查 `lookupInlineCset` 读取，`update.ts` 也会合并 `summary.inlineCsets`）。为控制种子体积，`push_stage` 省略全零 `bgp/bge`、`bgv:true`、未激活默认 `male` 及默认空 `bg/bgm/room`、默认 `p/e/sc/ms/ho`（前端均按同默认值处理）。
  - 支持打字机、语音播放与标签断言、BGM 循环、前后翻页、自动播放、进度记忆。
- `viewer/character-view.ts`：
  - 目录卡渲染零网络渐变徽标（游戏官方无独立 2D 角色卡面资源，CDN 仅有 71 张特殊剧情插图 `Portrait/*`，避免对不存在路径发请求造成 404）。立绘页签为干净的 `3D立绘`。
  - 立绘下方扩展面板提供 **服装下拉（日文服装名 + key）**、**动作下拉**、**表情下拉** 与 **半身/全身** 构图按钮。
  - 角色语音页签按 `<h3>` 分组标题精确绑定 voice 项（优先本地已下载文件，否则 `/api/media-resolve?k=voice` 按需拉取；也可点「下载」通过 `collect` 批量离线保存 m4a）。

## 4. 规模与验证

- 角色：210 个可鉴赏角色 + 1 个 `main` 全剧情总览条目。
- 剧本：6,124 篇全部内置 `downloaded: true`。
- 语音：29,481 条带日文原台词标签的角色语音索引（非 H 在前、H 在后）。
- 单测：`tests/detarikiz.test.ts`（路径映射、cset 解析、种子 <128MiB 与全量恢复、服务路由校验）。全仓 `npm test` 88/88 通过，`npx tsc --noEmit` 无错误。
- 真实浏览器 E2E（隔离端口 8806 + 独立 Chrome 9336 无头实例）：目录/立绘/换动作/换表情/换装 3D 像素变化、语音播放、剧情 3D 房间 + 多角色加载 + 语音字幕、未解锁 H 剧本与男角色动作接口全部通过，页面 JS 错误 0、HTTP >=400 0、贴图解码错误 0。

---

## 完整版增量更新、会话缓存与网页内 popup（2026-12-26 第二轮）

### 官方 API 会话协议要点（必须严格遵循）
- 请求 URL 只能是 `https://api.detarikiz.com/<ep>`，**严禁拼 `?uid=` 查询参数**（带 `?uid=` 会被判多设备顶号，返回 `500-714` 或业务码 `-506`）。
- 请求体：`gzip(JSON)` -> PKCS7 补满 16 字节 -> `AES-256-CBC` 加密原始字节（不是 Base64）POST，`Content-Type: application/x-www-form-urlencoded`，`Origin/Referer: https://res.detarikiz.com/`。
- 固定 AES Key/IV（登录后不换 key）：Key `E(a&AeS5c%~rUuk4Dz)LKFA,FdHKp6$q`，IV `yD&LccDc.jRZf+8S`。
- `r` 必须**严格单调递增**且所有请求**串行**（`session.ts` 内 `enqueue` 队列）；每次响应 `extra_data.session_id` 必须回写。
- 登录链：`init` -> `title{is_confirm:false}` -> `dmmCheck`（记录 `user_data.user_id/account_id`）-> 清空 `session_id` 再 `dmmCheck` -> `login{viewer_id:dmm_id, session_id:''}`（取响应 `extra_data.session_id`）。会话失效码 `500-7*` 自动重登并重试一次。
- 本地缓存：`<root>/state/session.json`（`dmm_id/guid/session_id/user_id/account_id/r/key/iv/updatedAt`），保存明文可复用；优先复用有效 `session_id`，失败自动重登。

### Chrome 非 top iframe 限制下的网页 popup 提取（`viewer/session-snippet.ts`）
- Chrome 内嵌游戏 iframe 的 Console 非 top 上下文不支持 `console.log` 输出与 `alert/prompt` 弹窗，因此 `CONSOLE_SNIPPET` 完全不用它们，而是在游戏页面绘制固定定位 DOM 弹窗 `#__dtk_session_popup`。
- 弹窗提供可编辑 `dmm_id/guid/session_id` 输入框、实时会话 JSON 文本框、「点此复制参数」（`execCommand('copy')` + `navigator.clipboard` 兜底）与关闭按钮。
- 同时 hook 当前窗口 `fetch` 与 `XMLHttpRequest`，拦截发往 `api.detarikiz.com` 的二进制请求体，在浏览器内用 WebCrypto AES-CBC 解密 + `DecompressionStream('gzip')` 解压（带纯文本/子串 JSON 兜底解析），自动回填 `dmm_id/guid/session_id/user_id/account_id` 并首次捕获成功时自动复制。

### 拉取新角色流程（`src/update.ts` + `story_compiler.py`）
- 前端宿主原生「拉取新角色」弹窗（`profile.discoverySession`）粘贴会话 JSON -> `POST /api/discover`（在宿主 `background-worker.ts` 子进程执行，持有 `state/pack.lock` 防止主进程 `GET /api/status` 误判 interrupted）-> 立即返回 202 `{type:'catalog',state:'running'}`。
- 流程：`ensureAuth` + 缓存 `session.json` -> 拉 `getFileList` 合并 `state/filelist.json`（`Source.fileList` 合并 seed + state，5s TTL，`getBundleByRel` 用 `.ver` sidecar 判断缓存新鲜度）-> 顺序拉 master（3/4/10/13/31/32/71/73/126）合并写 `state/masters.json` -> 计算新角色与目标剧本 `scenario_path`、下载新增/变更 `csl/script/` bundle（并发 10，可断点复用本地缓存）-> 新角色默认 cset 与 3D meta（`state/characters_extra.json`）-> Python worker 调 `story_compiler.run_job` 增量/全量编译故事 JSON 到 `library/stories/`（进度经 `summary.json.progress` 文件回传更新 `checked/targets`）-> 合并写回 `library/index.json` 的 `characters/stories`。
- 完成后写 `{state:'ready',type:'catalog',added,addedIds,newStories,...}`，宿主自动刷新目录、toast 提示并在弹窗里给出新角色直达按钮。
- 其它入口：角色页右下「会话缓存」按钮（`#dtk-session-launcher`）可随时查看本地缓存的会话参数、复制或验证新会话（`GET/POST /api/session`）。

### 播放器整合验证（`viewer/story-player.ts`）
- 台词文本（打字机、人名、backlog）+ Three.js 3D 场景（`Room/room<num>` 房间模型、2D 背景兜底、官方相机/自由相机）+ 3D 角色模型（合并 body/face/hair GLB、26 表情 Morph、Blink、动作 AnimationClip、服装切换、BlueMan H 男模）+ 语音 m4a（带 `voiceSeq` 过期保护）+ BGM m4a（循环、`volume=0.22`，遇 `stop/off/end` 暂停；改 `playBgm` 使其 stop 哨兵时真正暂停而非返回）。
- 2026-12-26 完整 E2E（隔离 HTTP 服务 + 宿主 `background-worker` 子进程 + 独立无头 Chrome）：**26/26 通过**，包含非 top iframe popup 捕获解密会话、`POST /api/discover` 真实登录拉取缺失角色 510 ゼラ 并入库、缓存会话读取、剧情文本 + 3D 角色/房间挂载与像素渲染、BGM 实际播放（`currentTime` 递增且 `paused=false`）、语音 m4a 解码可播、新角色关联剧情正常打开。`npm test` 全仓 95/95 通过，`tsc --noEmit` 0 错。

## 3D 剧情宏/动作/BlueMan 服装与体型修正（2026-12-26 第三轮）

针对 H 剧情回放截图反馈（角色静止站桩、动作不对、体型不对、BlueMan 服装/服装异常、男主与女主没配对）排查出以下根因并修复：

- **动作播放竞态与未加载完成判定**：`story-player.ts` `playMotion` 增加 `motionPending` 跟踪（`updateLoadingBadge` 同时计入动作待加载状态），消除连续跳转或换装后旧动作回调覆盖新动作、或模型刚加载完成但 `desiredMotion` 尚未赋值的竞态。动作应用后主动 `mixer.update(0.05)` + `renderer.render(...)`，不依赖后台节流中的 RAF。
- **官方宏内 `#if` 局部变量作用域 bug**：`story_compiler.py` 原来对普通 `#if` 分支传 `dict(env)` 浅拷贝执行，导致宏内 `$defArg3=999` 存在，但 `#if` 分支内赋值的 `$local0 = $state(Hero)` 在 `#endif` 后丢失。`BlueMan2` 因此走错 `#else` 分支，拼出不存在的 `bodyblue3_0_0` / `bodyblue22_0_0Tran2` 组合。现改为同作用域 `env` 执行分支（选项分支仍隔离 `env2`），且 `$x = $state(...)` 赋数值型。修正后 `@ChBlueMan/BlueMan2 0 3 22` 精确得到 `blue:22:bodyblue30_0_0:bodyblue22_0_0SwimSuit`（女孩服装同理，`cset` 换装只更新服装不强制把不可见 slot 的 `v` 置 `true`）。
- **BlueMan 模型导出与动作路由**：`BlueMan2` 宏指定 `bodyblue30_0_0`（含 `@bodyblue17~25_0_0{Naked|Clothe|Shirt|SwimSuit|...}` 精确 Prefab 名）；`buildMaleGlb(texNum, bundleStem, prefabName)` 优先按指定 bundle+Prefab 导出（`strictRoot: true`），失败依次回退 `bodyblue30_0_0` 同名 Prefab、再回退 `bodyblue3_0_0` 基础 Prefab。动作侧 `getMotionData`/`getAnimationClip` 支持 `BlueMan/xxx` 前缀路由到 `Human/BlueMan/` 目录与 `'blue'` 骨骼绑定集（与 `'std'` 隔离缓存 key），BlueMan 槽位不套用女主角色的 morph 表情权重。
- **旧数据目录种子刷新**：宿主 `initializeGameData` 对已有 `library/stories/*.json` 采用 `wx` 不覆盖写入；`src/index.ts` `initializeData` 新增 `refreshSeedStoriesIfStale`（按 `seed/catalog.json.gz` mtime 写入标记 `state/seed-story-refresh.json`，仅替换比新种子更早写入的旧种子 story JSON 与 `library/index.json`，不动更新下载的剧情与模型缓存）。
- **体型/面部参数与配对**：保持角色 `chara_meta` / `cset` 参数（`neck/mind/tall` 等）与 `pos`/`euler`/`sc` 世界变换按官方脚本 `SynchroMotion`（女主 slot=arg0、男主 slot=arg2，两者同 `p` 或各自锚点）与镜头 `camera` 对齐。
