import crypto from 'node:crypto';
import { encode, decodeMulti } from '@msgpack/msgpack';
import { API_AES_KEY_B64, API_AES_IV_B64, APP_RV } from './constants.ts';

const KEY = Buffer.from(API_AES_KEY_B64, 'base64');
const IV = Buffer.from(API_AES_IV_B64, 'base64');

let runtimeAppRv = '';
export function setRuntimeAppRv(appRv: string): void {
  runtimeAppRv = appRv || '';
}

export function appRvToAppV(appRv: string): string {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(appRv);
  if (!m) return '21400';
  return String(Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]));
}

export function aesEncrypt(data: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-cbc', KEY, IV);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function aesDecrypt(data: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-cbc', KEY, IV);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function packRequest(c: string, f: string, extra: Record<string, unknown> = {}): { body: string; form: Record<string, string> } {
  const payload: Record<string, unknown> = {
    c, f, sid: 'bogus', token: 'bogus', dtype: 'WebGL', app_v: appRvToAppV(runtimeAppRv || APP_RV), app_rv: runtimeAppRv || APP_RV, npf: '1',
    ...extra,
  };
  const plain = Buffer.from(encode(payload));
  const p = aesEncrypt(plain).toString('base64');
  const form = { p, c, f };
  const body = Object.entries(form).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return { body, form };
}

export function unpackResponse(buf: Buffer): any {
  const first = (b: Buffer): any => {
    for (const item of decodeMulti(b as any)) return item;
    return null;
  };
  const obj = first(buf);
  if (obj && typeof obj === 'object' && typeof (obj as any).p === 'string') {
    const pt = aesDecrypt(Buffer.from((obj as any).p, 'base64'));
    return first(pt);
  }
  return obj;
}
