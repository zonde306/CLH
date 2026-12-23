# あやかしランブル！X指定（ayarabux）CLH 适配与资源分析

本文档记录 `games/ayarabux` 模块的资源来源、接口加密方式、资源命名规则、EVSC 剧情解析与更新排查入口。调查基线：2026-12-23，主数据版本由游戏接口决定。

## 1. 结论速览

- **所有资源与接口都不需要登录会话**。`X-Authentication-Type: None` 即游客模式；没有 DMM 登录 cookie 也能调用 `GameStartup`、`MasterDataVersionCheck`、`MasterDataDownload` 并下载 Resource CDN。
- **CDN 有地域/出口 IP 限制**：直连 `game.ayarabu.com` 会得到 403（`awselb/2.0`），经日本出口代理可正常访问。CLH 运行时应设置代理环境变量（例如 `HTTPS_PROXY=http://127.0.0.1:11080`，`app/public-fetch.ts` 支持）。
- **AssetBundle 本体不加密**：CDN 返回 gzip 压缩的 UnityFS（Unity `6000.0.56f1`）资产包，解压后可直接用 UnityPy 解包；资源包不需要任何密钥。
- **需要解密的只有 API 请求/响应信封与主数据表**：游戏前端（IL2CPP WebAssembly）内嵌固定密钥 `aesydreoi8714dfgqw3nyanpksdgnu` 与固定 IV 派生规则（见 §3）。算法是 AES-256-CBC/PKCS#7。
- **资源路径 = SHA-256 盐化哈希**，盐 `aesydreoi8714dfgqw3nyanpksdgnu`、轮数 14、轮间 XOR `0x2C`；在 `source.ts` 的 `bundlePath()` 中实现（见 §4）。
- 剧情是 AssetBundle 内 TextAsset（`.evsc`），立绘/CG/背景是 Sprite，语音/BGM/SE 是 AudioClip；文本内容本身不加密。

## 2. 关键地址与结构

| 用途 | 地址 / 路径 |
| --- | --- |
| 游戏页面 | `https://play.games.dmm.co.jp/game/ayarabux`（iframe 至 `game.ayarabu.com/web/CreateNewsHtml`） |
| AssetBundle CDN | `https://game.ayarabu.com/AssetBundles/DmmR18Web/{bundleName}?param={param}`（HTTP 代理） |
| 资源清单 | `https://game.ayarabu.com/AssetBundles/DmmR18Web/DmmR18Web?param=639336276000000000`（AssetBundleManifest，139,502 条） |
| 主数据接口 | `https://game.ayarabu.com/api/MasterDataVersionCheck`、`/api/MasterDataDownload` |
| 启动接口 | `https://game.ayarabu.com/api/GameStartup` |
| 公共请求头 | `X-Authentication-Type: None`、`X-Platform-Type: 1`、`X-App-Version: 8050100`、`Content-Type: application/x-www-form-urlencoded` |

请求体/响应体是 `d=<base64url>&h=<sha256(d)>` 信封：`d` 是 msgpack 数据经 AES 加密后的 Base64URL（`=` 替换为 `.`），`h` 是字符串 `d=...` 的 SHA-256 十六进制（校验过请求与响应一致）。

## 3. 解密方式与逆向定位

### 3.1 密钥与信封算法

- 常量字符串 `TOKEN = "aesydreoi8714dfgqw3nyanpksdgnu"`（30 字节，来自 IL2CPP metadata 字符串字面量 & 运行时内存）。它既用于 API 信封密钥/IV 派生，也作为资源哈希盐。
- **请求加密**（`source.ts` `packRequest`）：
  ```ts
  key[j] = TOKEN[(3*j + 4) % 32]   // j = 0..15
  iv[j]  = TOKEN[32 + ((3*j + 3) % 16)] // j = 0..15
  cipher = AES-256-CBC/PKCS7(JSON->msgpack, key, iv)
  d = base64url(cipher).replaceAll('=', '.')
  h = sha256(`d=${d}`).hex
  body = `d=${d}&h=${h}`
  ```
- **响应解密**（`decryptEnvelope`）：从响应体取出 `d` 的值，`.` 换回 `=`，Base64URL 解码，用上面的 key/iv 做 AES-256-CBC/PKCS7 解密，得到 msgpack（`JSON.parse` 对应对象/数组）。
- **主数据表**：`MasterDataVersionCheck` 返回各表版本；`MasterDataDownload` 请求 `{ masterDataType, platformType:1, ipAddress:"139.162.91.23", fetchPolicy:1, supportDataFormat:1 }`，响应解密后得到表数据；当前 411 张表。模块只缓存需要的 14 张（`catalog-sync.ts` 的 `NEEDED_TABLES`）。
- 内置固定 IP 参数 `139.162.91.23`（`source.ts` `IP_ADDRESS`）实测可用；若服务端未来校验 IP，可改为当前出口 IP。

### 3.2 如何重新定位（版本更新 / 密钥变更时）

1. 下载 WebGL 构建中的 `data.gz`/`wasm.gz`/`framework.js.gz`（来自 `game.ayarabu.com/.../Shikigami/`）：`data.gz` 是 `UnityWebData1.0`，内含 `Il2CppData/Metadata/global-metadata.dat`；`wasm.gz` 是 IL2CPP WebAssembly。
2. 静态分析：
   - 用 Python 解析 metadata（v31，48 个 u32 头，method/typeDef/image 结构见 `games/ayarabux/src` 调查脚本与 `memory` 记录），搜索字符串 `aesydreoi8714dfgqw3nyanpksdgnu` 及 `x-authentication-type` 等。
   - 关键类：`CryptoUtility`（`encryptAtAES256CBCPKCS7Padding` / `decryptAtAES256CBCPKCS7Padding`）、`AppApiClient`（`makeParameterContents` / `packParameter` / `unpackParameter`）、`AppApiConst`、`AssetBundleDownloadUtility`（`makeAssetBundleFileNameHash` / `HASH_SALT` / `HASH_COUNT`）、`HashUtility.makeSha256Hash`。
   - wasm 方法表：方法 index = `(token & 0xFFFFFF) - 1`，取 `methodPointers[index]` 得到 elem 表（off=1）索引 `V`，最终函数号 = `elem[V-1]`。可用 `wasm2wat --no-check` 抽取函数体反汇编（调查产物 `/tmp/ayarabu`）。
3. 运行时动态验证（最可靠）：Chrome 浏览器调试端口挂 `WebAssembly.Instance` 钩子保存内存 `window.__wasmMem`，从内存搜索 `aesydreoi...`、接口响应字符串即可确认密钥与格式；也可直接抓取 `GameStartup`/`MasterDataDownload` 的请求体做已知向量验证。

### 3.3 资源包

- CDN 响应是 gzip 的 `UnityFS`（Unity 6000.0.56f1），未加密；`source.ts` `fetchBundle()` 会校验 `UnityFS` 头。
- URL 中 `param` 为清单里该 bundle 的 16 字节 `AssetBundleHash`（hex）；无 `param` 也可下载。资源文件名是逻辑名的盐化哈希（§4）。
- 清单：下载 `DmmR18Web` bundle 后用 UnityPy 读取 `AssetBundleManifest`（`python/unity_export.py command=manifest`），缓存为 `cache/manifest.json`。

## 4. 资源命名与内容映射

- **盐化哈希**（`bundlePath`）：`name = 路径中最后一段去掉最后扩展名；dir = 目录名（保留原扩展名判断）`，然后：
  ```
  data = UTF8(name + 'aesydreoi8714dfgqw3nyanpksdgnu')
  for i in 0..13:
      if i > 0: data = bytes(b ^ 0x2C for b in data)
      data = sha256(data)
  finalName = hex(data) + 最后一个扩展名   // 例: ui/logo.assetbundle -> c0b18a7c....assetbundle
  ```
  资源 URL：`AssetBundles/DmmR18Web/<目录>/<hash>.<ext>?param=<manifest hash>`。
- **角色/资源编号**（`unitResourceId`，4 位补零为 `Z`）：
  - 立绘：`ui/standing_chara/base/charaZ.assetbundle`（Sprite `myp_charaZ_base` 等，另有 broken/face 差分）
  - 卡面/头像：`ui/card/unit/chara_card_Z.assetbundle`、`ui/card/user_icon/chara_prf_Z_01.assetbundle`
  - 剧情立绘：`adventure/advcharacter/advcharacterZ.assetbundle`
  - 战斗切入：`battle/cutin/unit/btl_chara_cutinZ.assetbundle` 等
  - 剧情 CG：`adventure/advstill/advstill{Z}/still{Z}_scene{NN}.assetbundle`，Sprite `still{Z}_scene{NN}`
  - 背景：`adventure/advbg/advbg{Z}.assetbundle`
  - 剧情文本：`adventure/eventdata/eventdata{adventureId}.evsc`、`adventure/adv_str_data/adv_str_{advId}.strd`（`adventureId` 来自主数据表 21/71/128）
  - 语音/BGM/SE：主数据表 13 定义 SE ID→音频格式，表 14 定义 BGM ID→格式，表 15/252/253/254 共同生成逻辑路径与 bundle 名；`source.ts` / `story.ts` 的 `buildSoundResolver` 实现 `sound/<kind>/...` 规则（格式内 `{n:D4}` 等占位符由 `formatTemplate` 填充）。
- **主数据表**：`tableObjects()` 把 `msgpack record` 转为 `Record<string,unknown>[]`；`catalog.ts` 使用表 1（角色）、13/14/15/252/253/254（音频）、21/71/128（剧情）、314（CG）、78（角色语音）。表 1 的 `unitRarityId 5/4/3` 映射为 `★5/★4/★3`。

## 5. EVSC 剧情格式与播放器

- EVSC 4.00：8 字节 magic `EVSC4.00` + 9×u32 头（偏移 8..43）。指令流从 44 开始，每条 8 字节 `tag(u32)+value(u32)`：`tag=0xffffff00` 为指令（`opcode=value&0xff`，`argc=(value>>16)&0xff`），`0xffffff01` 为整数，`0xffffff03` 为字符串表偏移（表在 `stringTop`，NUL 分隔 UTF-8）。指令后紧跟 `argc` 个操作数。
- 用户指令 opcode 从 30 起算（`userInstNo = opcode - 30`）：`1 ReadMessage`（参数字符串×2、23、0、voiceId 等）、`5 CharaDelete`、`6 CharaDispRegistration`、`8 FilePreLoad`、`9 CharaMove`、`11 CharaOut`、`12 CharaSlide`、`13/14 WhiteIn/Out`、`17 Shake`、`18/19 CameraZoom`、`20/21 SeStop/SeStart`、`22/23 BgmStop/BgmStart`、`24 BgDispRegistration`、`25/26 BranchDisp/BranchResult`、`27 MessageWindowDispSwitch`、`28 EmotionSwitch`、`29 MoviePlay`、`38 FileLoad`、`41 StillDelete`、`42 StillDispRegistration`、`43 StillOut` 等。系统指令 opcode 0..30（EventScriptCtrl）由 `parseEvsc` 跳过。
- 剧情文本中的 `<name></name>` 会由 `normalizeText()` 替换为 `ご主人`，`$n` 转成换行。模块的 `story.ts` 仅处理播放器需要的指令（消息/背景/CG/语音/BGM/SE），未用的指令仍保留在 step 间被忽略。
- `strd`（STRL1.00）是剧情简介文本，解析时去除尾部 NUL；`.evsc` 输出到 `cache/text/<storyId>.evsc` 后由 `parseEvsc` 读取。

## 6. 更新与排查入口

- 版本变化：`catalog-sync.ts` 用 `MasterDataVersionCheck` 的版本列表计算 `sha256(JSON)[:16]`，变化时自动重新抓取 manifest + 所需主数据表并重建 `metadata/catalog.json`。
- 增量下载：`collect.ts` 依据 scope（`all/portraits/voices/cg/stories`）建立图像/音频/剧情任务，按 bundle 哈希去重下载到 `cache/bundles/sha256(key).bundle`，再调用 `python/unity_export.py` 导出 PNG/M4A/MP3/WAV。
- 目录/资源问题先看：`state/ayarabux-status.json`、`cache/manifest.json`、`metadata/catalog.json`；若 CDN 403 检查代理环境变量；若接口返回 `x-error-code` 非 0 检查请求头与信封实现。
