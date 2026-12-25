import { decode, decodeMulti, encode, ExtData, ExtensionCodec } from '@msgpack/msgpack';

/** Decompress one LZ4 block (`Lz4BlockArray` inner block, raw block format). */
export function lz4DecodeBlock(input: Uint8Array, uncompressedLength?: number): Uint8Array {
  const box = { out: new Uint8Array(uncompressedLength && uncompressedLength > 0 ? uncompressedLength : Math.max(1024, input.length * 4)) };
  let ip = 0;
  let op = 0;
  const reserve = (n: number) => {
    if (box.out.length >= n) return;
    const next = new Uint8Array(Math.max(box.out.length * 2, n));
    next.set(box.out.subarray(0, op));
    box.out = next;
  };

  while (ip < input.length) {
    const token = input[ip++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b = 0;
      do {
        if (ip >= input.length) throw new Error('LZ4 字面量长度越界');
        b = input[ip++];
        litLen += b;
      } while (b === 255);
    }
    reserve(op + litLen);
    box.out.set(input.subarray(ip, ip + litLen), op);
    ip += litLen;
    op += litLen;
    if (ip >= input.length) break;
    if (ip + 2 > input.length) throw new Error('LZ4 匹配偏移越界');
    const offset = input[ip] | (input[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new Error(`LZ4 非法匹配偏移 ${offset}`);
    let matchLen = token & 15;
    if (matchLen === 15) {
      let b = 0;
      do {
        if (ip >= input.length) throw new Error('LZ4 匹配长度越界');
        b = input[ip++];
        matchLen += b;
      } while (b === 255);
    }
    matchLen += 4;
    reserve(op + matchLen);
    for (let i = 0; i < matchLen; i++) {
      box.out[op + i] = box.out[op - offset + i];
    }
    op += matchLen;
  }
  return box.out.subarray(0, op);
}

function encodeLiteralBlock(bytes: Uint8Array): Uint8Array {
  const head: number[] = [];
  if (bytes.length < 15) head.push(bytes.length << 4);
  else {
    head.push(15 << 4);
    for (let rest = bytes.length - 15; rest >= 255; rest -= 255) head.push(255);
    head.push((bytes.length - 15) % 255);
  }
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head, 0);
  out.set(bytes, head.length);
  return out;
}

let plainInner: ExtensionCodec | null = null;
let taggedInner: ExtensionCodec | null = null;
function innerCodec(extTag: boolean): ExtensionCodec {
  if (extTag) {
    if (!taggedInner) {
      taggedInner = new ExtensionCodec();
      for (let t = 0; t < 128; t++) {
        const ty = t;
        taggedInner.register({ type: ty, encode: () => null, decode: () => `ext${ty}` });
      }
    }
    return taggedInner;
  }
  if (!plainInner) {
    plainInner = new ExtensionCodec();
    for (let t = 0; t < 128; t++) plainInner.register({ type: t, encode: () => null, decode: () => null });
  }
  return plainInner;
}

/** Decode MessagePack-CSharp Lz4MessagePackSerializer payloads (single or multi root). */
export function decodeCSharpLz4(bytes: Uint8Array, opts: { multiRoot?: boolean; extTag?: boolean } = {}): any[] {
  const outer = new ExtensionCodec();
  let lengths: number[] | null = null;
  for (let t = 0; t < 128; t++) {
    outer.register({
      type: t,
      encode: () => null,
      decode: data => {
        lengths = [];
        for (const v of decodeMulti(data)) lengths!.push(Number(v));
        return null;
      },
    });
  }
  const inner = innerCodec(!!opts.extTag);
  const vals: any[] = [];
  const emit = (blocks: Uint8Array[]): boolean => {
    if (!blocks.length || !lengths || !lengths.length) return false;
    const parts = blocks.map((b, i) => lz4DecodeBlock(b, lengths![i]));
    let total = 0;
    for (const p of parts) total += p.length;
    const full = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { full.set(p, offset); offset += p.length; }
    for (const v of decodeMulti(full, { extensionCodec: inner, useBigInt64: true })) vals.push(v);
    return true;
  };
  if (opts.multiRoot) {
    for (const root of decodeMulti(bytes, { extensionCodec: outer, useBigInt64: true })) {
      if (!Array.isArray(root)) vals.push(root);
      else if (!emit(root.filter((e): e is Uint8Array => e instanceof Uint8Array))) vals.push(root);
    }
  } else {
    const root = decode(bytes, { extensionCodec: outer, useBigInt64: true });
    emit(Array.isArray(root) ? root.filter((e): e is Uint8Array => e instanceof Uint8Array) : []);
  }
  return vals;
}

export const decodeMasterRows = (bytes: Uint8Array): any[][] => {
  const dec = decodeCSharpLz4(bytes, { multiRoot: true, extTag: false });
  let rows: any[] = dec.length === 1 && Array.isArray(dec[0]) ? dec[0] : dec;
  if (rows.length && Array.isArray(rows[0]) && Array.isArray(rows[0][0])) rows = rows[0];
  return rows as any[][];
};

export const decodeSceneBin = (bytes: Uint8Array): any[] => decodeCSharpLz4(bytes, { multiRoot: false, extTag: true });

export function encodeSceneBin(scene: any): Uint8Array {
  const body = encode(scene, { useBigInt64: true });
  return encode([new ExtData(98, encode(body.length)), encodeLiteralBlock(body)]);
}

export const toNum = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'bigint') return Number(v);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Also support collector-exported raw `scene_<id>.json` scripts (already decoded command arrays). */
export function sceneArrayFromBinOrJson(bytes: Uint8Array, fileName = ''): any[] {
  const trimmed = String.fromCharCode(...bytes.subarray(0, 16)).trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || fileName.endsWith('.json')) {
    const text = new TextDecoder('utf-8').decode(bytes);
    const j = JSON.parse(text);
    if (Array.isArray(j)) {
      // Either `[sceneArray]` or `[tag, row]` or raw scene `[id, ...]`
      if (j.length && Array.isArray(j[0]) && Array.isArray(j[0][4])) return j;
      if (j[0] === 32 && Array.isArray(j[1]) && Array.isArray(j[1][16])) return j[1][16];
      if (Array.isArray(j[4])) return [j];
    }
    if (j && typeof j === 'object' && Array.isArray(j.commands)) {
      // Legacy collector `story/*/scene_*.json` objects -> wrap as scene tuple for converter
      return [j];
    }
  }
  return decodeSceneBin(bytes);
}
