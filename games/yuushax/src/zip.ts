import { inflateRawSync } from 'node:zlib';

/** Extract the single (or named) entry of a standard PKZIP archive into memory. */
export function unzipEntry(archive: Buffer, expectedName?: string): { name: string; data: Buffer } {
  if (archive.length < 22) throw new Error('ZIP 文件太小。');
  let eocd = -1;
  const minOffset = Math.max(0, archive.length - 65557);
  for (let i = archive.length - 22; i >= minOffset; i--) {
    if (archive.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('未找到 ZIP 中央目录。');
  const count = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录损坏。');
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLen = archive.readUInt16LE(offset + 28);
    const extraLen = archive.readUInt16LE(offset + 30);
    const commentLen = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (expectedName && name !== expectedName && n < count - 1) {
      // Prefer exact match when specified; fall back to sole entry below.
      continue;
    }
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏。');
    const lNameLen = archive.readUInt16LE(localOffset + 26);
    const lExtraLen = archive.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = archive.subarray(start, start + compressedSize);
    let data: Buffer | null = null;
    if (method === 8) data = inflateRawSync(raw);
    else if (method === 0) data = Buffer.from(raw);
    if (!data) throw new Error(`不支持的 ZIP 压缩方式：${method}`);
    return { name, data };
  }
  throw new Error(expectedName ? `ZIP 中找不到 ${expectedName}。` : 'ZIP 中没有可用文件。');
}
