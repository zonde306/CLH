# あいりすミスティリア！R（imys_r）CLH 适配与资源分析

本文档记录 `games/imys_r` 模块的资源来源、解密方式、文本解析规则与更新/排查入口，方便后续游戏版本更新时快速定位。调查基线：2026-12-23，资源版本 `20261218_1`。

## 1. 结论速览

- **不需要登录、不需要账号、不需要游戏会话**即可获取目录、剧本、立绘、头像、表情差分、CG、背景与全部剧情语音等已适配资源。唯一依赖是能访问 CDN 的网络出口（CDN 有地域封锁，部分非日本出口会返回 CloudFront `403`；当前环境经本机代理 `http://127.0.0.1:11080` 可访问）。
- 游戏资源版本不通过登录接口获取：`GET https://rkyfxfex.aimia.dmmgames.com/master/list` 返回 `403`，但错误 JSON 中仍包含 `versions.assetversion`（当前 `20261218_1`）。模块的 `resolveAssetVersion()` 专门解析该字段。
- 资源全在公开 CDN：
  - 主机：`https://rkyfxfex.cdn.aimia.dmmgames.com`
  - 目录/资源清单：`/{assetversion}/assetbundle/WebGL/WebGL`（Unity AssetBundle，文档称 catalog bundle）
  - 资源包：`/{assetversion}/assetbundle/WebGL/{assetName}.encrypted?x={hash}`
  - 剧情语音 manifest：`/{assetversion}/assetbundle/sound/WebGL/SCENARIO/manifest.json`
  - 剧情语音包：`/{assetversion}/assetbundle/sound/WebGL/SCENARIO/{path}`（如 `Favorite/sin_00101.acb`，可带 `?x={hash}`，不需要登录）
- 资源包加密为 **IV(16 字节) + AES-256-CBC/PKCS#7**，密钥为 `HMAC-SHA256(secret="dB3aqcLtAmBd", keyBase="RWd3NusabzRc")`。实现集中在 `games/imys_r/src/source.ts`（`decryptBundle` / `assetUrl` / `catalogUrl`）。
- 剧情是 AssetBundle 内的 `TextAsset`（`scenarios/quest/main_*.jp`），不是纯文本下载；经上述解密后用 UnityPy 解包即可得到 UTF-8 文本，不需要登录。
- 立绘为 `characters/tati/<3位角色编号><2位服装编号>` 内的 `Sprite`（通常包含 `stand/default/smile/shy/ang/gag` 六张差分）；`stand` 是素体，表情是叠加其上的小 Sprite，位置参数来自 bundle 内 TextAsset `setting`。头像为 `characters/icon/<code>`。

## 2. 关键地址与数据结构

| 用途 | 地址 / 路径 |
| --- | --- |
| 资源版本（无鉴权探测） | `https://rkyfxfex.aimia.dmmgames.com/master/list`（403 JSON 中 `"assetversion"`） |
| Catalog（AssetBundleManifest） | `https://rkyfxfex.cdn.aimia.dmmgames.com/{version}/assetbundle/WebGL/WebGL` |
| AssetBundle | `https://rkyfxfex.cdn.aimia.dmmgames.com/{version}/assetbundle/WebGL/{name}.encrypted?x={hash}` |
| 语音 manifest | `https://rkyfxfex.cdn.aimia.dmmgames.com/{version}/assetbundle/sound/WebGL/SCENARIO/manifest.json` |
| 语音包（ACB） | `https://rkyfxfex.cdn.aimia.dmmgames.com/{version}/assetbundle/sound/WebGL/SCENARIO/{path}` |
| 语音线索（key） | `webgl.data` → WebData 内 `data.unity3d` → GameObject `CriWareInitializer`（MonoBehaviour，raw 字符串，当前 `62049655719861786`） |
| 游戏前端（供人工定位） | `https://play.games.dmm.co.jp/game/imys_r` → iframe `https://rkyfxfex.aimia.dmmgames.com/pc/...` |
| Unity 版本 | Unity `6000.0.76f1`，WebGL 构建 |

`WebGL` catalog 是普通 UnityFS 文件（未加密），用 UnityPy 读取 `AssetBundleManifest` 后得到 `{ assetName: md5hex }` 映射（当前 36,225 条）。`assetName` 的目录约定（当前版本）：

- `scenarios/quest/main_*.jp`：主线剧情（当前 329 个；另见 §5 的 6 位 ID 特例）
- `scenarios/event/...`、`scenarios/training/...`、`scenarios/dress/...`、`scenarios/combo/...`、`scenarios/favorite/...`：其他剧本类别（当前模块只采集 `quest` 主线）
- `characters/tati/<code>`：角色立绘 Sprite 包
- `characters/icon/<code>`：角色头像
- `backgrounds/...`：背景（模块在剧情解析后按 `BGDraw` 引用下载）
- `scenarios/quest|favorite/*.jp` 对应语音：`Quest/<id>.acb` / `Favorite/<id>.acb`（见 SCENARIO manifest）

游戏里用来拼 URL 的公开 JS/字符串可见于 `assets.../webgl.framework.js` 与游戏内日志（如 `Asset file downloaded. name=scenarios/quest/main_00001_1.jp, hash=...`），但**只靠静态 URL 猜路径会得到 S3 AccessDenied**；必须用 catalog 中的 `name` 与 `hash` 组合上面的 URL 模板。不要把 `assetbundle/WebGL/{name}` 写成 `assetbundle/{name}`，也不要漏掉 `.encrypted?x={hash}`。

CDN 返回示例（未加密目录/加密资源均为 `200`，无 set-cookie 依赖）：
- `curl -x http://127.0.0.1:11080 https://rkyfxfex.cdn.aimia.dmmgames.com/20261218_1/assetbundle/WebGL/WebGL -o WebGL`
- `curl -x http://127.0.0.1:11080 'https://.../assetbundle/WebGL/scenarios/quest/main_00001_1.jp.encrypted?x=<hash>'`

## 3. 加密方式与逆向定位

### 3.1 已知格式

- 密文文件开头不是 `UnityFS`；前 16 字节是随机/随机化 IV，其余为 AES-256-CBC 密文（PKCS#7 填充）。
- 密钥派生：
  ```ts
  const SECRET_KEY = 'dB3aqcLtAmBd';
  const KEY_BASE = 'RWd3NusabzRc';
  const key = createHmac('sha256', Buffer.from(SECRET_KEY, 'utf8'))
    .update(Buffer.from(KEY_BASE, 'utf8')).digest();
  // IV = ciphertext[0..16]; AES-256-CBC decrypt(ciphertext[16..]); 结果应以 'UnityFS' 开头
  ```
- 参考实现：`games/imys_r/src/source.ts` 的 `decryptBundle()`、`encryptForTest()`；验证时检查解密结果前 7 字节为 `UnityFS`。此前用 AES 候选密钥/模式暴力尝试失败，后来通过 IL2CPP dump 找到了真实路径。

### 3.2 如何定位（加密方式或密钥变更时）

1. 从游戏 WebGL 目录下载 `webgl.data`（43,673,070 字节）、`webgl.framework.js`（613,968 字节）、`webgl.wasm`（68,888,478 字节）。`webgl.data` 内含 IL2CPP metadata（magic `0xFAB11BAF`，当前在 `webgl.data` 偏移 23032130（0x15F7142）附近，可用脚本搜 magic/`global-metadata.dat`）。
2. 用 [Il2CppDumper](https://github.com/Perfare/Il2CppDumper) 对 `webgl.wasm`/`webgl.data` 或提取出的 `GameAssembly` 进行 dump（本机曾使用 `/tmp/imys/Il2CppDumper.exe` 与 `/tmp/imys/webgl.data` 等临时产物）：
   - 从 `webgl.data` 提取 metadata 到 `global-metadata.dat`（需按 IL2CPP v31 头解析，或使用 `Il2CppDumper` 自带输入）；
   - `Il2CppDumper.exe webgl.wasm global-metadata.dat out` 生成 `dump.cs`、`script.json`、`il2cpp.h`、`stringliteral.json`。
3. 在 `dump.cs` 搜索关键类/方法：
   - `DMM.OLG.Unity.Engine.AssetBundleManager` / `AssetBundleLoadFromCacheOrDownloadOperation` / `AssetBundleLoadFromStreamingAssetsOperation`
   - `LoadAssetBundleCache` 会构造 `Crypt` 并调用 `Crypt.Decrypt(bytes, keyBaseString)`，然后 `AssetBundle.LoadFromMemoryAsync`
   - `Crypt` 类里有默认字段/常量：`DefaultSecretKey="dB3aqcLtAmBd"`、`DefaultKeyBase="RWd3NusabzRc"`；这些值也可能出现在 `stringliteral.json` 与 metadata 字符串表里。`DUF.Engine.Crypto` 是另一套旧/通用混淆工具（TripleDES/SHA256/ExclusiveOR），不是本资源包的加密入口，别走错。
4. 确认 `Crypt.Decrypt` 的算法实现：当前版本的方法体就是 IV + AES-256-CBC + PKCS7，使用 `HMAC-SHA256(secret, keyBase)`。若游戏更新换算法，按 `LoadAssetBundleCache` 的调用链重新确认，并用新向量验证。
5. 验证命令（先解密一个剧本包再判断）：
   ```sh
   node --import tsx -e "const fs=require('fs');const {decryptBundle}=require('./games/imys_r/src/source.ts');const b=decryptBundle(fs.readFileSync('/tmp/imys/quests/main_00001_1.jp.unity3d'));console.log(b.subarray(0,7).toString())"
   ```
   应输出 `UnityFS`。

### 3.3 剧情语音（CRI AAC / M4A）

语音文件不在 WebGL 加密 bundle 里，而是直接公开的 ACB（CriWare AtomCueSheet）：

- `SCENARIO/manifest.json` 的 `entries` 给出 `{path,size,hash}`，例如 `Favorite/sin_00101.acb`、`Quest/main_00001_1.acb`。按 `story.asset` 映射：`scenarios/favorite/sin_*.jp` → `Favorite/<id>.acb`；`scenarios/quest/main_*.jp` → `Quest/<id>.acb`。
- ACB 内是 @UTF 表 + AFS2 容器。音频波形为 **CRI AAC（M4A）并经过 keystream 加密**；`cridecoder.decode_acb_to_wav_bytes(acb, key=0)` 可以把 cue 名（即 `Voice("...")` 的语音名）映射到原始加密 M4A 字节（`extension == 'm4a'`）。
- 解密 key 来自 `webgl.data` 内嵌 WebData：提取 `data.unity3d` 后，UnityPy 读取 `CriWareInitializer`（MonoBehaviour，当前 path_id=375）的 raw 数据，其中字符串为 **17 位** `62049655719861786`（注意不是 16 位 `...178`；raw 格式含长度前缀，用 `re.finditer(rb'[\x20-\x7e]{4,}')` 或直接字符串提取）。
- keystream 算法（`games/imys_r/python/unity_export.py` 的 `decrypt_aac()`，源自 CriCodecs `awb_aac_encryption.hpp` / vgmstream）：`keycode=int(key)` 取有效 52 位；`k0..k3`、`seed0..3` 按位派生；`xor=add=(2*seed0)|1`、`mul=(4*seed2)|1`；每 0x10000 字节更新 `mul=((4*seed2+seed3*(mul&0xfffc))&0xfffd)|1`、`add=(2*seed0+seed1*(add&0xfffe))|1`；每字节 `xor=(xor*mul+add)&0xffff; byte ^= xor>>8`。
- 解密后前 40 字节应为 `00 00 00 18 ftypisom 00 00 00 00 isommp42 00 00 00 08 free ... mdat`；浏览器可直接播放 `.m4a`，也可用 `ffprobe` 验证 `format_name=mov,mp4,m4a,...`。
- 更新排查：若 `Voice` 有名字但无文件，先查 SCENARIO manifest 是否存在对应 ACB；若存在但 `cridecoder` 报错，升级 `requirements.txt` 中的 `cridecoder`；若解密后不是 M4A，按 §3.2 重新从 `webgl.data` 找 `CriWareInitializer` 的 key 字符串（可能游戏更新换 key）；不要走 HCA/vgmstream 路线（本游戏是 AAC）。

### 3.4 之前的逆向笔记（历史，供参考）

- IL2CPP metadata 定位：`webgl.data` 中搜索 `FAB11BAF` → metadata 起点；头部含各表 offset/size；类型表 88 字节/项、方法表 36 字节/项、字段表 12 字节/项。
- `Crypt` 属于 `DMM.OLG.Unity.Engine`，静态密钥字符串地址可由 `stringliteral.json` 查到；`LoadAssetBundleCache` 调用 `Crypt.Decrypt` 是最终确认。
- 早期对 `dB3aqcLtAmBd`/`RWd3NusabzRc` 做过错误假设（把 `DB3...` 合并成一把 key 再 AES 试错），失败原因是未做 `secret→HMAC-SHA256→keyBase` 的 KDF 以及未使用密文前 16 字节做 IV；文档保留此教训，遇到类似包先看调用链。
- `webgl.wasm` 没有 name section；静态符号搜索只能作辅助，解析应走 IL2CPP dump。

## 4. UnityPy 解包桥

`games/imys_r/python/unity_export.py` 是唯一与 Unity 资源交互的 Python 入口（stdin JSON → stdout JSON）。依赖安装：`python3 -m venv`（必须 GIL 版 CPython，不要 3.14t 自由线程）后 `pip install -r games/imys_r/requirements.txt`（当前 `UnityPy==1.25.4`、`cridecoder`）；项目封装命令：

```sh
npm run setup:python -- imys_r
```

它支持四个命令：

- `{"command":"catalog","source":"<WebGL路径>"}`：读取 `AssetBundleManifest`，返回 `{bundles:{assetName:md5hex}}`。
- `{"command":"scenario","items":[{"id":...,"source":...,"output":...}]}`：读 TextAsset 写 UTF-8 文本，逐项返回错误。
- `{"command":"voices","items":[{"id":...,"source":"<acb>","outputDir":...,"names":[...]}]}`：用 cridecoder 找 cue、`decrypt_aac()` 解密 M4A，按 `names` 过滤并写 `<voiceName>.m4a`，返回 `{items:[{id,files:[{name,file,size}]}]}`。
- `{"command":"export","items":[...]}`：
  - `kind:"tati"`：读 `setting`，导出 `stand` → `tati-stand.png`，把每个表情 Sprite（`default/smile/shy/ang/gag/option...`）合成到 `stand` 上 → `tati-<name>.png`，返回 `sprites:[{name,file,width,height,face,...}]` 与 `setting`。
  - `kind:"icon"`：导出头像 PNG。
  - `kind:"cg"`：导出 CG PNG。
  - `kind:"background"`：导出背景 Texture2D/Sprite 为 `<name>.png`。

常用的人工排查方式：
```sh
.tools/python/imys_r/Scripts/python.exe - <<'PY'
import UnityPy
for o in UnityPy.load('path/to/decrypted.unity3d').objects:
    if o.type.name == 'TextAsset':
        print(o.read().m_Script[:1000])
PY
```

若新版本 Unity 资源格式无法解析，先升级 `UnityPy` 并跑 `npm run setup:python -- imys_r`；若 manifest 字段变化，检查 `command_catalog` 返回的 hash 拼接方式。

## 5. 剧本文本格式与解析规则

主线文件：`scenarios/quest/main_*.jp`（AssetBundle 内为单个 `TextAsset`）。解包后为 `//` 注释 + 命令 + 台词行：

```
//========================================メインストーリー　17章10話　（main_170010_1）
//--章番号：17章10話（前編）
//--タイトル：シャロンの勇気、ポリンの弱気

//--背景：山（119）★★
	BGDraw	("bg_avg_119");
	Refresh	(FADE);
	Tati	(01,117,01,01,+0);
	Voice	("amv117_a71_01380");
アリン「...」
```

解析器 `games/imys_r/src/story.ts`：

- 元数据：优先读 `//--章番号：`、`//--タイトル：`；若 `章番号` 缺失，用首行 `メインストーリー　17章10話`/`アフター` 回退。部分后篇（`*_2`）没有 `タイトル` 注释，采集时从同前缀 `*_1` 的 meta 继承标题（见 `collect.ts` 的 `sibling` 逻辑）。
- 没有标题的 `N章アフター`（当前 9 话）是有意允许的空标题，`storyDisplayTitle` 回退显示章名。
- 命令行正则：`^([A-Za-z][A-Za-z0-9_]*)\s*\((.*)\)\s*;?$`。
  - `Tati(slot, base, outfit, face, position)`：`base`+`outfit` 拼 5 位 `code`；`slot` 是舞台槽位（01/02）；`face` 枚举 `01=default, 02=smile, 03=shy, 04=ang, 05=gag, 06=option, 07=option2, 08=option3`（更多 option 顺延）；`position`（`+0`、`-2`、`+2`、`±3`）用于舞台左右定位。每句保存当前舞台快照 `stage:[{slot,code,face,position}]`。
  - `ClrTati(slot)`：清除指定槽位（无参数清空全部）。
  - `BGDraw("bg_...")`：记录当前背景名；所有引用背景写入 `backgrounds` 数组，采集时按 catalog `backgrounds` 映射下载对应 bundle。
  - `Voice("...")`：附加到下一句 `voice`；采集阶段下载对应 ACB、解密后在同级写 `voiceFile: 'audio/<storyId>/<voice>.m4a'`。
- 选项：`Select N, {选项1,选项2};` + `switch( %0 ) { case 0: ... break case 1: ... break }` 解析为 `{kind:'choice', text:'', choices:[{text,steps:[...]}]}`；分支内步骤与主步骤结构相同（含各自 `stage/background/voiceFile`）。没有分支内容的单选项会生成空 `steps` 的 choice，播放器点击后直接继续。
- 台词正则：`^([^\s「」『』]{1,24})[「『](.*)[」』]$`；说话人经 `cleanText()` 去 ruby/标签后记录。无引号的行作为 `narration`（旁白）；`%user_name` 替换为“主人公”。
- 输出 JSON（`formatVersion:2`）：`{format:'imys-r-story', formatVersion:2, id, asset, title, storyTitle, chapter, chapterNumber, episode, part, cast, backgrounds, steps:[{kind:'narration'|'dialogue'|'choice', speaker?, text, background?, voice?, voiceFile?, stage?, choices?}], dialogue, speakerVotes}`。`dialogue` 统计含分支内的对话数。

### 5.1 更新时的重点坑

1. **ID 与排序**：实际 `main_*` 文件名长度不统一：
   - 绝大多数为 5 位数字（`main_00001_1`、`main_00101_1`、`main_01001_1`、`main_11001_1`、`main_17001_1` …）；
   - 当前有 2 个 6 位遗留文件 `main_170010_1`、`main_170011_1`，与 5 位 `main_17010_1`/`main_17011_1` 似为重复发布（内容有差异）。不要再用“数字拆分章节/话数”的假设；章节/排序以 `storyMeta[id].chapter` 为准。
   - `source.ts` 的 `chapterSortKey()` 解析 `N章M話（前編/後編）`/`N章アフター`，`storySortKey(asset, chapter)` 生成 `章节-话|id` 排序键；`parseStoryAsset()` 仅用于提取 `id` 和 part。
2. **`quest-meta` 清理**：历史临时脚本曾用 Windows glob 路径 `quests\\main_...jp.unity3d`，键名必须规范化为 `main_..._N`（去掉目录、`.unity3d`、`.jp`），否则 title/chapter 匹配失败，seed 会全部显示 id。
3. **seed 中的未下载剧情**：`seed/catalog.json.gz` 的 `library/index.json` 包含 329 条 `downloaded:false` 的剧情元数据，前端会显示为“未下载”禁用项；`extract.ts` 会保留 catalog 中尚未下载的剧情条目，避免点击“更新目录”后列表消失，下载后自动替换为 `downloaded:true`。
4. **其他剧本类别**：当前索引 `scenarios/quest`（主线）与 `scenarios/favorite`（親愛度/角色剧情），按 `photo-meta` 归属角色。如要扩展 `event/`、`training/`、`dress/`、`combo/`，先在 catalog `bundles` 中枚举对应前缀，再沿用同一套 `scenario` 解包 → `parseStory()` → 资源采集流程；部分类别可能是单文件或多 TextAsset，需要先观察 `UnityPy` 对象列表。
5. 6 位遗留文件若希望去重，应在 `buildCatalog` 的 quest 过滤阶段处理，不要在解析器随意 `replace` ID。
6. **剧情立绘 outfit 与角色 ID 不同**：剧本 `Tati(slot, base, outfit, face, pos)` 生成完整 5 位 code（如 `00101`、`00105`、`001me`）。親愛度剧本可能挂在 `00101` 下但舞台引用 `00105`/`001me`。`collect` 会从已解析剧本的 `stage[].code` 中提取同 base 的额外 outfit，自动下载对应 `tati` bundle 并加入 `extract`；播放器在目标 outfit 尚未下载时按前 3 位 base 回退到任何已保存的同角色立绘（优先同表情），再找不到才隐藏该槽位。

## 6. CLH 模块结构与运行流程

```
games/imys_r/
  game.json                 # id imys_r / name / label
  requirements.txt          # UnityPy==1.25.4、cridecoder
  python/unity_export.py    # UnityPy stdin/stdout 桥
  src/
    source.ts               # CDN URL、版本解析、解密、story sort key
    unity.ts                # venv Python 调用封装
    catalog.ts              # catalog/names/story-meta 读写、buildCatalog
    catalog-sync.ts         # 解析版本→下载公开 WebGL manifest→重建 catalog
    story.ts                # 剧本文本→结构化 JSON
    collect.ts              # 下载/解密/解包/解析/写 library 与状态
    extract.ts              # 扫描已解密资源、导出 PNG、写 library/index.json
    index.ts                # /api/status /api/collect /api/discover 服务
  viewer/
    profile.ts              # CLH 角色/剧情视图适配
    story-player.ts         # 视觉小说播放器（背景/立绘表情/选项/语音）
    entry.ts                # CharacterVault.register('imys_r', ...)
    styles.css
  dist/module.js            # npm run build:viewer 生成，勿手改
  seed/catalog.json.gz      # 初始目录：metadata/catalog.json、names、story-meta、library/index.json
```

运行流程：

- 首次打开/创建项目：`app/initialize.ts` 解压 seed，建立 `parsed-data/imys_r/metadata/*`、`library/index.json`、`project.json`。
- 点击“更新目录” → `POST /games/imys_r/api/discover` → `syncCatalog()`：`resolveAssetVersion()` 取版本 → 下载公开 `WebGL` catalog → Python `catalog` 命令 → `buildCatalog()` 重写 `metadata/catalog.json`（保留已有 names/story-meta）→ `extract()` 刷新 `library/index.json`。
- 角色/剧情下载 → `POST /games/imys_r/api/collect` `{id, scope:'all'}` → 模块 `collect()`：
  - 若 assetversion 变化，先自动 `syncCatalog()`；
  - 按角色生成任务：`main` 为全部 quest story；普通角色为 tati+icon；URL 用 `assetUrl(version, name, hash)`；
  - `app/download.ts` 的 `downloadUrls()` 下载到 `cache`（pack manifest/body）；
  - `source.decryptBundle()` 解密；缓存写入 `cache/decrypted/<sha24>.unity3d`；
  - `main` / 角色 `favorite`：Python `scenario` 提取文本 → `parseStory()`（`formatVersion:2`，含 choices/stage/backgrounds）→ 写 `library/stories/<bucket>/<id>.json`，更新 names/story-meta/catalog；已有旧格式 JSON 会自动重解析；
  - 剧情解析后收集引用背景：按 catalog `backgrounds` 映射生成 `kind:background` 任务下载/解密；收集 `voice` 引用：读 `SCENARIO/manifest.json` 对应 ACB 下载，Python `voices` 解密 M4A 到 `library/audio/<storyId>/`，回填每一步 `voiceFile`；
  - `extract()`：对存在的 tati/icon/cg/background 用 Python `export` 导出 `library/images/<role>/tati-*.png`（含合成表情）、`icon.png`、CG，以及 `library/backgrounds/<id>.png`；从剧情收集角色 `voices`，更新 `library/index.json`（含 `backgrounds` 数组、`stats.audio`）。
- 状态文件 `state/imys-status.json`；`/api/status` 读取，busy 锁不存在但状态 running 时显示 interrupted。

**新增/更新版本的常规操作**（一般无需改代码）：

1. 保证 `games/imys_r/dist/module.js` 是最新：`npm run build:viewer`。
2. 启动 `npm start`（若需代理：`HTTPS_PROXY=http://127.0.0.1:11080 npm start`）。
3. 打开 imys_r 页面点“更新目录”；观察 `parsed-data/imys_r/metadata/catalog.json` 的 `version` 与 `generated` 是否更新，以及 `library/index.json` 角色数是否变化。
4. 下载一个角色/一话主线验证：检查 `cache/decrypted/` 中以 `UnityFS` 开头的文件、`library/images/.../tati-*.png`、`library/stories/main/main_00001_1.json`。
5. 若更新目录失败：按 §2/§3 用 curl 查 `master/list` JSON 的 `assetversion`、下载 `WebGL` 并用 Python 验证；若解密失败，按 §3.2 重新 dump IL2CPP；若 manifest 解析失败，检查 `unity_export.py` 与 UnityPy 版本。

## 7. 验证记录（2026-12-23）

- `npm run typecheck` ✅
- `npm run build:viewer` ✅（含 `imys_r`）
- `npm run setup:python -- imys_r` ✅（venv + UnityPy 1.25.4）
- seed：`games/imys_r/seed/catalog.json.gz`（约 324 KB，包含 4851 条背景映射），1027 角色（main + 1026 tati）、329 条主线 + 305 条親愛度剧情元数据，标题已按 `章 + 标题` 修正。
- 发现/目录：`syncCatalog` 读取版本 `20261218_1`、36,225 bundles、1027 角色、329 剧情；`/api/discover` 后 `library/index.json` 保留 329 条 `downloaded:false` 剧情。
- 角色采集：`10101`（冥王 [01]）下载 2 个资源包（tati+icon），解密解包得到 6 张立绘（stand + 表情合成）+ 1 头像，状态 `ready`，0 errors。
- 完整流程回归（2026-12-23，`00101`，`scope=all`）：重解析 10 话親愛度（`formatVersion:2`，含选项/舞台快照/背景引用），下载并解密 19 张背景（10 话引用去重）、10 个剧情 ACB，生成 779 个语音 `.m4a`；`extract` 导出 6 张合成表情立绘、2 张 CG，`config` 0 errors，`stats`：`audio=779`、`portraits` 含表情。样本 `sin_00101.json` 的 choice/voiceFile/stage 字段正确，`ffprobe` 验证解密 M4A 可播放。
- 主线采集：`main` 全量 329 话（约 39s），下载/解密/提取/解析均成功，0 errors；`library/stories/main/` 329 个 JSON，样本 `main_00101_1.json` 标题 `1章1話 《天庭》の怠け者`、对话/语音/背景字段正确。
- 服务端集成：`/api/games` 返回 `imys_r`，`/games/imys_r/` 返回页面，`/api/discover`、`/api/collect` 后台任务与 `/library/...png` 读取均 200。
- 未使用任何登录态/DMM Cookie；测试仅通过公开 CDN 与公开 403 版本响应。

## 8. 快速排查清单

| 现象 | 先看 |
| --- | --- |
| 更新目录 HTTP 错误 / 无版本 | `curl -x <proxy> https://rkyfxfex.aimia.dmmgames.com/master/list` 是否返回包含 `assetversion` 的 JSON；是否被 CDN 地域封锁 |
| catalog 下载 403 | 版本号是否从 403 JSON 正确提取；CDN 出口是否在日本区域/代理可用 |
| 资源 URL 403 S3 | 是否使用 catalog 的 `hash` 构成 `.../{name}.encrypted?x={hash}`，而不是猜路径 |
| 解密失败/不是 UnityFS | 密文 <32 字节、长度非 16 倍数、key 是否变；按 §3.2 重新 dump `Crypt` |
| 剧情标题都像 `main_xxx` 或空 | `story-meta.json` 键是否为规范 ID、`parseStory` 是否有标题、后篇 meta 是否从 `_1` 继承 |
| 排序错乱 | 使用 `chapterSortKey`/`storySortKey`，不要用 `parseStoryAsset` 的数字拆章节 |
| 立绘/头像缺 | `npm run setup:python -- imys_r` 是否成功；`python/unity_export.py` 是否升级 UnityPy 后运行；查看 `library/index.json.issues` |
| 立绘只有素体/表情缺失 | 检查 `tati` bundle 的 `setting` TextAsset 与 `Sprites`；`unity_export.py` 已将小尺寸表情合成到 `stand`，输出 `portrait.face` 字段 |
| 剧情某句不显示立绘 | 看该步 `stage[].code`（可能是同角色其他 outfit 如 `00105`/`001me`）；播放器会优先用精确 code，缺失时回退同 base 已保存立绘；如要精确 outfit，重新采集该角色剧情（`collect` 会自动下载同 base 的舞台 tati bundle） |
| 背景不显示/显示“未下载” | 剧情 JSON 是否有 `backgrounds` 引用；`metadata/catalog.json` 是否有 `backgrounds` 映射；`library/backgrounds/<id>.png` 是否存在。注意 **R18 大小写**：剧本引用 `R18/hcg_...`，CDN bundle 名为 `backgrounds/r18/hcg_...`；`catalog.ts` 的 `backgroundKey()/backgroundAsset()` 已统一归一化查询，旧项目无需重建目录 |
| 语音不播放/无文件 | 查 `SCENARIO/manifest.json` 的 `Quest/<id>.acb` / `Favorite/<id>.acb`、`library/audio/<storyId>/*.m4a`、`unity_export.py voices` 的 `cridecoder` 是否安装；解密 key 是否变化（按 §3.3） |
| 选项不出现/分支错位 | 检查 `parseStory()` 是否输出 `kind:'choice'` 且分支 `steps` 非空；查看源脚本 `Select` 后的 `switch`/`case`/`break` 结构是否变化 |
| 页面显示“未下载”无法点击 | 这是 seed 中剧情元数据的正常状态；到“主线剧情”下载后变为 `downloaded:true` 可读 |
| 新增资源类别 | 查 catalog bundle 的 `name` 前缀，用 UnityPy 先看对象类型再扩展 `collect`/`extract` |

- 占位资源：`characters/tati/00001` 解包后仅为 4×4 全透明占位图（约 69 字节），目录构建时会过滤 `000` 开头的 base，避免出现一个没有立绘的假角色。

## 角色扩展内容（2026-12-23 补充）

- **立绘**：`characters/tati/{code}` 里除 `stand` 外都是表情差分（约 135~164 px 脸部贴图），不是完整立绘。导出时不再删除表情，而是按 bundle 内 `setting` 的 `face` 坐标将每个表情合成到 `stand` 上（`unity_export.py`），输出 `portraits` 包含素体 `stand` 与 `default/smile/shy/ang/gag/option*` 完整图，并保留 `face` 字段供剧情播放器按 `Tati` 表情索引切换。
- **背景**：`backgrounds/<bgId>.jp`（如 `bg_avg_102.jp`）→ `library/backgrounds/<bgId>.png`，由剧情 `BGDraw` 引用触发下载；`catalog.backgrounds` 保存全量映射。
- **剧情语音**：`Favorite/sin_*.acb` / `Quest/main_*.acb` 内含 CRI AAC 加密 M4A；`cridecoder` 提取 cue + `decrypt_aac` 解密，保存 `library/audio/<storyId>/<voice>.m4a`；剧情 JSON 的每步 `voiceFile` 与角色 `voices` 列表都指向它；播放器自动/可重播语音，角色页也显示剧情语音列表。
- **CG**：对应 bundle 为 `backgrounds/r18/hcg_{code}{nn}.jp`（`code` 是 5 位角色编号，`nn` 为 01/02…；例如 `00101` → `hcg_0010101.jp`、`hcg_0010102.jp`）。解包后是 1280×720 `Texture2D/Sprite`；CG 通过 `cg` scope 或 `all` 获取，保存为 `library/images/{code}/cg-{name}.png`，元数据进入角色 `cg[]` 和 `library/index.json` 的 `images`（category=`cg`）。
- **角色剧情（親愛度ストーリー）**：`scenarios/favorite/sin_{base}{nn}[b].jp`，按角色 3 位 base 关联（同 base 的衣装共用）。例如 `00101` → `sin_00101`…`sin_00108b`（10 话）。脚本格式与主线一致，可直接用 `parseStory()`；标题从首行 `親愛度ストーリー　アシュリー01（sin_00101）` 提取。保存到 `library/stories/favorite/{id}.json`；`all` / `stories` scope 会下载并解析。
- **注意**：`00101` 的“剧情”和“CG”以前为空，是因为早期实现只做了主页 `main` 主线 + `tati` 立绘 + icon；现在刷新并重新点 00101 的「更新获取资源」即可补齐（10 话親愛度 + 2 张 CG）。公开 CDN 仍然无需登录。
