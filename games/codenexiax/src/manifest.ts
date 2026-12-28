export interface YooAssetRecord {
  path: string;
  bi: number;
  deps: number[];
}

export interface YooBundle {
  index: number;
  name: string;
  stem: string;
  crc: number;
  md5: string;
  size: number;
  deps: number[];
}

export interface ParsedManifest {
  yooVersion: string;
  packageName: string;
  packageVersion: string;
  assetCount: number;
  assets: YooAssetRecord[];
  bundles: YooBundle[];
}

/** 解析 YooAsset 2.x WebGL 二进制清单（.bytes，OOY\0 头）。 */
export function parseYooManifest(buf: Buffer | Uint8Array): ParsedManifest {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 32 || b.subarray(0, 4).toString('latin1') !== 'OOY\0') {
    throw new Error('不是有效的 Codenexia YooAsset 清单（缺少 OOY 魔数）。');
  }
  let pos = 4;
  const need = (n: number) => {
    if (pos + n > b.length) throw new Error('清单数据提前结束。');
  };
  const u8 = () => { need(1); return b[pos++]; };
  const u16 = () => { need(2); const v = b.readUInt16LE(pos); pos += 2; return v; };
  const i32 = () => { need(4); const v = b.readInt32LE(pos); pos += 4; return v; };
  const u32 = () => { need(4); const v = b.readUInt32LE(pos); pos += 4; return v; };
  const str = () => {
    const len = u16();
    need(len);
    const s = b.toString('utf8', pos, pos + len);
    pos += len;
    return s;
  };

  const yooVersion = str();
  u8();
  i32(); i32(); i32();
  str();
  const packageName = str();
  const packageVersion = str();
  str(); // build timestamp

  const assetCount = i32();
  u16();
  const assets: YooAssetRecord[] = [];
  for (let i = 0; i < assetCount; i++) {
    const path = str();
    const a = u16();
    need(a * 2); pos += a * 2;
    const c = u16();
    need(c * 2); pos += c * 2;
    const bi = i32();
    const dc = u16();
    const deps: number[] = [];
    for (let j = 0; j < dc; j++) deps.push(i32());
    u16();
    assets.push({ path, bi, deps });
  }

  // 资产表后紧跟 u16 0 哨兵，随后直接是 bundle 记录流（无单独 count 前缀）。
  const sentinel = u16();
  if (sentinel !== 0) throw new Error(`清单资产表结束哨兵异常：${sentinel}`);

  const bundles: YooBundle[] = [];
  while (pos < b.length) {
    const name = str();
    const crc = u32();
    const md5 = str();
    u32(); // f1
    const size = i32();
    need(7); pos += 7; // 7 字节保留字段（实测全 0）
    const depCount = u16();
    const deps: number[] = [];
    for (let j = 0; j < depCount; j++) deps.push(i32());
    const stem = name.endsWith('.bundle') ? name.slice(0, -7) : name;
    bundles.push({ index: bundles.length, name, stem, crc, md5, size, deps });
  }

  return { yooVersion, packageName, packageVersion, assetCount, assets, bundles };
}

export class CodenexiaManifest {
  parsed: ParsedManifest;
  bundleByStem = new Map<string, YooBundle>();
  bundleByName = new Map<string, YooBundle>();
  assetMap = new Map<string, YooAssetRecord>();
  private lowerAssetMap = new Map<string, string>();

  constructor(parsed: ParsedManifest) {
    this.parsed = parsed;
    for (const b of parsed.bundles) {
      this.bundleByStem.set(b.stem, b);
      this.bundleByName.set(b.name, b);
    }
    for (const a of parsed.assets) {
      this.assetMap.set(a.path, a);
      this.lowerAssetMap.set(a.path.toLowerCase(), a.path);
    }
  }

  get bundleCount(): number { return this.parsed.bundles.length; }
  get assetCount(): number { return this.parsed.assets.length; }
  get packageVersion(): string { return this.parsed.packageVersion; }

  hasAsset(assetPath: string): boolean {
    return this.assetMap.has(assetPath) || this.lowerAssetMap.has(assetPath.toLowerCase());
  }

  bundleForAsset(assetPath: string): YooBundle | null {
    const real = this.assetMap.has(assetPath)
      ? assetPath
      : this.lowerAssetMap.get(assetPath.toLowerCase());
    if (!real) return null;
    const a = this.assetMap.get(real);
    return a ? this.parsed.bundles[a.bi] || null : null;
  }

  /** 找出满足指定前缀/条件的资源路径。 */
  findAssets(predicate: (p: string) => boolean): string[] {
    return this.parsed.assets.map(a => a.path).filter(predicate);
  }
}
