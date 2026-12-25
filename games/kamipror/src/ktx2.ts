import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(path.join(process.cwd(), 'package.json'));

let ktxModulePromise: Promise<any> | null = null;
let sharpPromise: Promise<any> | null = null;

function vendorDir(): string {
  const candidates = [
    path.join(__dirname, '../vendor'),
    path.join(process.cwd(), 'games/kamipror/vendor')
  ];
  for (const dir of candidates) if (fs.existsSync(path.join(dir, 'libktx_read.js'))) return dir;
  return candidates[0];
}

function getKtxModule(): Promise<any> {
  if (!ktxModulePromise) {
    ktxModulePromise = (async () => {
      const dir = vendorDir();
      const code = fs.readFileSync(path.join(dir, 'libktx_read.js'), 'utf8');
      const factory = new Function('require', '__dirname', '__filename', 'module', `${code}\nreturn createKtxReadModule;`)(
        nodeRequire, dir, path.join(dir, 'libktx_read.js'), { exports: {} }
      );
      const wasmBinary = fs.readFileSync(path.join(dir, 'libktx_read.wasm'));
      const mod = await factory({ wasmBinary });
      mod.__TextureCtor = mod.ktxTexture || mod.texture;
      return mod;
    })().catch(error => {
      ktxModulePromise = null;
      throw error;
    });
  }
  return ktxModulePromise;
}

function loadSharp(): Promise<any> {
  if (!sharpPromise) sharpPromise = import('sharp').then(m => m.default || m);
  return sharpPromise;
}

/** Transcode a KTX2/Basis-U texture from KSD into a PNG buffer. */
export async function transcodeKtx2ToPng(bytes: Uint8Array): Promise<Buffer> {
  const [mod, sharp] = await Promise.all([getKtxModule(), loadSharp()]);
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  const texture = new mod.__TextureCtor(input);
  try {
    const vkFormat = Number(texture.vkFormat ?? 0);
    if (vkFormat === 0 || typeof texture.transcodeBasis === 'function') {
      const rc = texture.transcodeBasis(mod.transcode_fmt.RGBA32, 0);
      if (rc !== 0 && rc?.value !== 0) throw new Error(`KTX2 转码失败（错误码 ${String(rc?.value ?? rc)}）。`);
    }
    const width = texture.baseWidth;
    const height = texture.baseHeight;
    if (!(width > 0 && height > 0)) throw new Error('KTX2 尺寸无效。');
    const img = texture.getImage(0, 0, 0);
    const raw = Buffer.from(img.buffer, img.byteOffset, img.byteLength);
    if (raw.byteLength !== width * height * 4) throw new Error(`KTX2 像素长度不符：${raw.byteLength} != ${width * height * 4}`);
    return await sharp(raw, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 6 }).toBuffer();
  } finally {
    texture.delete();
  }
}
