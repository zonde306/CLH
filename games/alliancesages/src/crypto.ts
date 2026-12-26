import { createDecipheriv } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';

export const TABLE_KEY = Buffer.from('59076247955067694624341737726362', 'ascii');
export const TABLE_IV = Buffer.from('6873179246473134', 'ascii');

/** Decrypt clientData.zip entries: Base64(AES-256-CBC(JSON[, gzip])) */
export function decryptTableEntry<T = Record<string, unknown>>(raw: Buffer | string): T {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  const first = buf.toString('utf8', 0, Math.min(buf.length, 16)).trim();
  let data: Buffer;
  if (first.startsWith('{') || first.startsWith('[')) {
    data = buf;
  } else {
    const encrypted = Buffer.from(buf.toString('utf8').trim(), 'base64');
    const decipher = createDecipheriv('aes-256-cbc', TABLE_KEY, TABLE_IV);
    const dec = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    if (dec[0] === 0x1f && dec[1] === 0x8b) {
      data = gunzipSync(dec);
    } else if (dec[0] === 0x78) {
      try { data = inflateSync(dec); } catch { data = dec; }
    } else {
      data = dec;
    }
  }
  return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')) as T;
}
