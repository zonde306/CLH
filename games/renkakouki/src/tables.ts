import fs from 'node:fs';
import path from 'node:path';
import type { AnyMap } from './source.ts';

interface FieldDef { n: string; t: string; }
interface Schema {
  root: Record<string, { table: string; cls: string }>;
  classes: Record<string, Record<string, FieldDef>>;
}

let cachedSchema: Schema | null = null;
export function getTableSchema(): Schema {
  if (!cachedSchema) {
    cachedSchema = JSON.parse(fs.readFileSync(path.join(__dirname, 'table-schema.json'), 'utf8')) as Schema;
  }
  return cachedSchema;
}

export function readVarint(buf: Buffer, state: { p: number }): bigint {
  let result = 0n;
  let shift = 0n;
  while (state.p < buf.length) {
    const byte = buf[state.p++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result;
    shift += 7n;
    if (shift > 70n) throw new Error('varint 过长');
  }
  throw new Error('varint 提前结束');
}

export interface WireField { fn: number; wt: number; v: bigint | Buffer; }

export function parseWire(buf: Buffer): WireField[] {
  const state = { p: 0 };
  const out: WireField[] = [];
  while (state.p < buf.length) {
    const tag = Number(readVarint(buf, state));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 0) throw new Error('非法字段号 0');
    if (wt === 0) out.push({ fn, wt, v: readVarint(buf, state) });
    else if (wt === 2) {
      const len = Number(readVarint(buf, state));
      if (state.p + len > buf.length) throw new Error('子消息长度越界');
      out.push({ fn, wt, v: buf.subarray(state.p, state.p + len) });
      state.p += len;
    } else if (wt === 1) {
      if (state.p + 8 > buf.length) throw new Error('fixed64 越界');
      out.push({ fn, wt, v: buf.subarray(state.p, state.p + 8) });
      state.p += 8;
    } else if (wt === 5) {
      if (state.p + 4 > buf.length) throw new Error('fixed32 越界');
      out.push({ fn, wt, v: buf.subarray(state.p, state.p + 4) });
      state.p += 4;
    } else throw new Error(`不支持的 wire type ${wt}`);
  }
  return out;
}

function toInt(v: bigint): number {
  const neg = v >= (1n << 63n);
  const val = neg ? v - (1n << 64n) : v;
  return Number(val);
}

function decodeIntArray(values: WireField[]): number[] {
  const out: number[] = [];
  for (const item of values) {
    if (item.wt === 0) out.push(toInt(item.v as bigint));
    else if (item.wt === 2) {
      const b = item.v as Buffer;
      const st = { p: 0 };
      while (st.p < b.length) out.push(toInt(readVarint(b, st)));
    }
  }
  return out;
}

export function decodeRow(buf: Buffer, fields: Record<string, FieldDef>): AnyMap {
  const grouped = new Map<number, WireField[]>();
  for (const f of parseWire(buf)) {
    const arr = grouped.get(f.fn);
    if (arr) arr.push(f); else grouped.set(f.fn, [f]);
  }
  const row: AnyMap = {};
  for (const [fnStr, def] of Object.entries(fields)) {
    const fn = Number(fnStr);
    const list = grouped.get(fn);
    if (!list || !list.length) continue;
    const first = list[0];
    if (def.t === 'string') row[def.n] = (first.v as Buffer).toString('utf8');
    else if (def.t === 'double') row[def.n] = first.wt === 1 ? (first.v as Buffer).readDoubleLE(0) : Number(first.v);
    else if (def.t === 'float') row[def.n] = first.wt === 5 ? (first.v as Buffer).readFloatLE(0) : Number(first.v);
    else if (def.t === 'int[]') row[def.n] = decodeIntArray(list);
    else row[def.n] = toInt(first.v as bigint);
  }
  return row;
}

/** Decode DataSetting root protobuf into table arrays for known tables. */
export function decodeTables(buf: Buffer, onlyTables?: Set<string>): Record<string, AnyMap[]> {
  const schema = getTableSchema();
  const result: Record<string, AnyMap[]> = {};
  for (const field of parseWire(buf)) {
    if (field.wt !== 2) continue;
    const rootDef = schema.root[String(field.fn)];
    if (!rootDef) continue;
    if (onlyTables && !onlyTables.has(rootDef.table)) continue;
    const clsFields = schema.classes[rootDef.cls] || {};
    const rows: AnyMap[] = [];
    for (const item of parseWire(field.v as Buffer)) {
      if (item.fn !== 1 || item.wt !== 2) continue;
      try { rows.push(decodeRow(item.v as Buffer, clsFields)); } catch { /* skip malformed row */ }
    }
    result[rootDef.table] = rows;
  }
  return result;
}

/** Decode jp_lang protobuf: field 1 repeated values, field 2 repeated keys. */
export function decodeLang(buf: Buffer): Record<string, string> {
  const values: string[] = [];
  const keys: string[] = [];
  for (const f of parseWire(buf)) {
    if (f.wt !== 2) continue;
    if (f.fn === 1) values.push((f.v as Buffer).toString('utf8'));
    else if (f.fn === 2) keys.push((f.v as Buffer).toString('utf8'));
  }
  const dict: Record<string, string> = {};
  const n = Math.min(values.length, keys.length);
  for (let i = 0; i < n; i++) dict[keys[i]] = values[i];
  return dict;
}

export function parseIntList(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw.map(Number).filter(n => Number.isFinite(n));
  const s = String(raw || '').trim();
  if (!s || s[0] !== '[') return [];
  try {
    const arr = JSON.parse(s);
    return Array.isArray(arr) ? arr.map(Number).filter(n => Number.isFinite(n)) : [];
  } catch { return []; }
}
