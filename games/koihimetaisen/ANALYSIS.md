# 恋姫†大戦 PREMIUM（koihimetaisen）资源与适配说明

- 页面入口：`https://play.games.dmm.co.jp/game/koihimetaisen_x_3819321`
- 引擎：**Cocos Creator 3**（WebGL HTML5，SystemJS bundle），非 Unity。
- 鉴权 / IP / 加密：**无需登录鉴权、不限制地区 IP、资源无加密**（仅有标准 HTTP 压缩）。CDN 直连即可下载。

## 资源地址

- 游戏 H5 根：`https://prod-cdn-dmm.koihimetaisen.com/browser/`
- Cocos Bundle：`remote/remoteAssets`，完整 URL：
  - 序列化索引（import JSON / TextAsset / JsonAsset）：`.../browser/remote/remoteAssets/import/<uuid前2位>/<uuid>.<suffix>.json`
  - 原生文件（图片 WebP / 音频 MP3）：`.../browser/remote/remoteAssets/native/<uuid前2位>/<uuid>.<nativeExt>`
- `config.<version>.json`：从 `browser/index.html` → `index.<hash>.js` → `application.<hash>.js` → `settings.<hash>.json` 中的 `assets.bundleVers.remoteAssets` 解析出 `<version>`。
- Cocos UUID 解码：`source.ts: decodeUuid` 按 Cocos 压缩 UUID 规则把首段 8 位 base64 字符展开为 32 位 hex，再插入标准 UUID 连字符。原始 `_uuid` 解压后通常即 36 位带 `-` 的 UUID（去 `-` 后拼接 native 扩展名）。

## Cocos import 序列化格式

未打包进 pack 的单文件 import JSON 为 Cocos 紧凑序列化数组，例如：

```
[1,0,0,[["cc.TextAsset",["_name","text"],1]],[[0,0,1,3]],[[0,"main_110101","<剧本文本>"]]]
```

- `cc.TextAsset` 取实例数组中的 `text` 字段；`cc.JsonAsset` 取 `json` 字段（可能为 `[{data: rows}]`，需解包 `rows`）。
- `cc.ImageAsset` 的 `_native` 通常带 `.webp`（个别需探测 `.png`）；`cc.AudioClip` 的 `_native` 为 `.mp3`。

## 本地路径映射

- 图片 Cocos 路径 `<path>`（如 `adv/bg/advbg_100101`）→ `<root>/library/images/<path>.webp`
- 音频 Cocos 路径 `sound/<sub>` → `<root>/library/audio/<sub>.mp3`
- 头像：`characters/ch_<7位unitId>/images/character_thumb`（cc.ImageAsset，取 WebP）
- 立绘身体：`adv/characters/<asset>/<asset>/body<n>`，表情：`adv/characters/<asset>/<asset>/excludeFolder/emotion<id>`（`<asset>` 为 `<7位unitId>_<costumeIdx>`，如 `1001001_1`）
- 立绘坐标 `.layout`（cc.TextAsset JSON）：
  - `info.canvas`：`{image:{w:2000,h:2000}, center:{x:999,y:655}, ...}`（不同立绘 `center` 略有差异）
  - `root.elements`：`[{name:"body_1", image:"body1"}, {name:"emotion_14", x:951, y:404, w:114, h:117, ...}]`
  - 游戏内以角色 root 原点 `(0,0)` 对应画布 `canvas.center`、body 与 emotion 均为 top-left 锚点。因此 2000×2000 画布内 body 画在 `(0,0)` 全尺寸、emotion 画在 `(rect.x, rect.y, rect.w, rect.h)` 即像素级对齐。角色缩放/位置/翻转围绕该脸中心变换。

## 主数据与剧本清单

- 主数据 `cc.JsonAsset`：`masterData/Unit_m_characters`（178 名恋姬，`id` 4 位、`name` 历史名、`s_name` 爱称、`cv`）、`Unit_m_units`（`m_unit_id` 7 位、`m_character_id` 4 位）、`Adv_m_advs`（主线/活动/卡面标题）、`Card_m_scene_cards`、`Sound_m_bgms`（`m_id` BGM token → `m_path` / `m_title`）。
- 剧本 TextAsset 位于 `adv/scenario/<name>`（`main_<...>` 155 篇、`char_<7位unitId><编号>`、活动与 `sub_` 卡面等，总计 639 篇）。
- 角色页索引共 189 个条目：3 个剧情合集（`0000` 主线、`0001` 活动、`0002` 卡面·其他，`kind` 为 `story-group`）+ 178 名恋姬 + 8 名支线/NPC（一刀、渚、千咲希、剣丞、カズト、綺羅、彗、水明）。

## 剧本指令要点（`src/script.ts`）

- 对白为 `桃香 「...」`（无 `<com>` 标签），旁白为纯文本；支持 `<r=假名>汉字</r>` ruby 去标签、`//` 行内注释剥离、`$[名]` 变量展开（`@def 名 1001001_`）。
- 纯文本按**空行分段**合并为一句台词（与官方 `AdvCommandParser` 一致，段内多行用 `\n` 连接），而非逐行成句。
- 以 `@` 开头的行为指令；**`@@` 前缀是官方 `getOpeCode` 的“阻塞等待执行完成”变体（如 `@@fade`、`@@customFade`、`@@titleOn`），不是注释**，必须与单 `@` 一样解析执行；`#` 标签与注释行忽略。
- 剧本按行推进快照：`lines` 每项为一条对白/旁白，携带当时的完整舞台状态（`bgs`、立绘 `stands`、动画 `anims`、`speakerFace`、BGM、镜头与遮罩），因此任意跳转/回退均可直接恢复正确画面。
- 特殊指令语义：
  - `@overlayOut dur [r g b]` 为帘幕盖上（`fade=1`，默认黑 `rgb(0,0,0)`），`@overlayIn` 为帘幕拉开（`fade=0`）；`@customFade <图> dur flag` 中 `flag==1` 对应 `fade=0`、否则盖上黑场。
  - 背景/立绘层叠：`@set bg <slot> <path>` 建立槽位节点，`@fade <type> <slot> <durMs> <0..255>` 设置该槽位透明度（`alpha=0` 隐藏、`255` 提到顶层），`@fade` 不改全屏遮罩 `fade`；全屏遮罩由 `overlayOut/In` 控制。常用叠层过渡为 `@set bg 0 ...` + `@@fade bg 0 ...` → `@set bg 1 ...` + `@@fade bg 1 ...`。
  - `@title <文本>` 设章节词条文本，`@titleOn 1|0` 显示/隐藏居中大标题词条卡（快照 `titleCard`），`@titleOut` 清除；`@cineSco 1|0` 控制电影黑边（`cine`）；`@shake` 递增 `shakeId` 触发屏幕震动。
  - `@display <type> <slot> <0/1>` 与 `@alpha <type> <slot> <0..255>` 立即设置显示/透明度；`@pos` 支持立绘槽位及 `backsprite`/`sprite` 层位移。
  - `@highlight <槽位>`：匹配立绘亮度 1，其余可见立绘亮度 0.5（RGB 128,128,128）。
  - `@scale` 参数为千分比且负值表示水平镜像（如 `-1000` → `scaleX = -1`）。
  - `@fadeAll` 只作用于立绘而非全屏。
  - `@fv`：说话人立绘特写（官方 `AdvCharacterSprite`，舞台位置 `(x+160, y)`、默认缩放 `0.7`，与普通立绘同样用 2000×2000 身体 + 表情贴图渲染，非小头像框）与明暗聚焦。注：部分片段（如两篇秘话开场）官方用纯深灰底 `advbg_900101`（#252525）配 `@mesDisplay 0` + `@fv` 立绘对白，背景暗色为原作设计。
- 语音：`@playAutoVo 【名】` 配合 `@def SVP sound/voice/adv/<unitId>/` 生成 `<folder>/vo_<folderNum>_<unitId>_<3位序号>`，并校验 `cc.AudioClip` 是否真实存在（全库命中率约 100%）。

## 下载范围（scope）

- `portraits`：全部服装立绘 body、表情、坐标 layout 与头像。
- `cg`：剧本引用的背景/CG 及动态 CG 序列前 6 帧静态图。
- `voices`：该角色全部剧本语音与已生成剧本对应的语音库列表。
- `stories`：剧本涉及的全部立绘、CG/背景、动画帧、语音、BGM、SE，并生成 `library/stories/<id>.json`。
- `all`：以上全部。

目录种子：`seed/catalog.json.gz` 含完整角色与 639 篇剧本元数据及初始 `library/index.json`，首次打开游戏页由 `app/initialize.ts` 自动恢复；点击「更新目录」可重新从 CDN 拉取最新清单。
