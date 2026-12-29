import fs from 'node:fs';
import path from 'node:path';
import SCHEMAS from './table-schemas.json';
import { BUNDLES } from './config.ts';
import { getBundleConfig, findAsset, downloadAsset } from './bundles.ts';
import { writeJsonAtomic } from './source.ts';

type FieldType = 'int' | 'str' | 'rawstr' | 'f32' | 'f64' | 'byte' | 'intArr' | 'floatArr';
interface FieldSpec {
  name: string;
  type: FieldType | 'list';
  uns?: boolean;
  elem?: FieldSpec;
}
export type TableCell = string | number | null | TableCell[];
export interface TableRow { [key: string]: TableCell }

const SCHEMA_MAP = SCHEMAS as unknown as Record<string, FieldSpec[]>;

class TableReader {
  buf: Buffer;
  pos = 0;
  strs: (string | null)[] = [];
  constructor(buf: Buffer) { this.buf = buf; }

  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('表二进制意外截断');
    return this.buf[this.pos++];
  }

  readInt(uns = true): number {
    const b0 = this.byte();
    let v = b0 & 0x7f;
    if (b0 & 0x80) {
      const b1 = this.byte(); v |= (b1 & 0x7f) << 7;
      if (b1 & 0x80) {
        const b2 = this.byte(); v |= (b2 & 0x7f) << 14;
        if (b2 & 0x80) {
          const b3 = this.byte(); v |= (b3 & 0x7f) << 21;
          if (b3 & 0x80) { const b4 = this.byte(); v |= (b4 & 0x7f) << 28; }
        }
      }
    }
    v = v >>> 0;
    return uns ? v : ((v >>> 1) ^ -(v & 1));
  }

  readString(): string | null {
    const n = this.readInt(true);
    if (n === 0) return null;
    if (n === 1) return '';
    const len = n - 1;
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  readStr(): string {
    const idx = this.readInt(true);
    return (idx < this.strs.length ? this.strs[idx] : '') || '';
  }

  readF32(): number { const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v; }
  readF64(): number { const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
  readArrLength(): number { const n = this.readInt(true); return n > 10000 ? 0 : n; }

  readIntArr(): number[] {
    const n = this.readArrLength();
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(this.readInt(false));
    return out;
  }

  readFloatArr(): number[] {
    const n = this.readArrLength();
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(this.readF64());
    return out;
  }

  readByType(type: FieldType, uns?: boolean): string | number | number[] | null {
    switch (type) {
      case 'int': return this.readInt(uns !== false);
      case 'str': return this.readStr();
      case 'rawstr': return this.readString();
      case 'f32': return this.readF32();
      case 'f64': return this.readF64();
      case 'byte': return this.byte();
      case 'intArr': return this.readIntArr();
      case 'floatArr': return this.readFloatArr();
    }
  }
}

export function parseTable(buf: Buffer, tableName: string): TableRow[] {
  const schema = SCHEMA_MAP[tableName];
  if (!schema) throw new Error(`未内置表 schema：${tableName}`);
  const r = new TableReader(buf);
  r.byte();
  r.readInt(true); // block length
  r.readString(); // md5
  r.readString(); // table name
  const nstr = r.readInt(true);
  r.strs = [];
  for (let i = 0; i < nstr; i++) r.strs.push(r.readString());
  const count = r.readInt(true);
  const rows: TableRow[] = [];
  for (let i = 0; i < count; i++) {
    const row: TableRow = {};
    for (const col of schema) {
      if (col.type === 'list' && col.elem) {
        const n = r.readArrLength();
        const arr: (string | number)[] = [];
        for (let j = 0; j < n; j++) {
          const v = r.readByType(col.elem.type as FieldType, col.elem.uns);
          if (typeof v === 'string' || typeof v === 'number') arr.push(v);
        }
        row[col.name] = arr;
      } else {
        const v = r.readByType(col.type as FieldType, col.uns);
        row[col.name] = v;
      }
    }
    rows.push(row);
  }
  return rows;
}

export function loadCachedTable(root: string, tableName: string): TableRow[] | null {
  try {
    const file = path.join(root, 'metadata', 'cache', `table-${tableName}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as TableRow[];
  } catch { return null; }
}

export async function fetchTable(root: string, tableName: string, force = false): Promise<TableRow[]> {
  if (!force) {
    const cached = loadCachedTable(root, tableName);
    if (cached && cached.length) return cached;
  }
  const cfg = await getBundleConfig(root, BUNDLES.jpTables);
  const loc = findAsset(cfg, BUNDLES.jpTables, 'common_' + tableName);
  if (!loc) throw new Error(`日服表 bundle 中找不到 common_${tableName}`);
  const buf = await downloadAsset(BUNDLES.jpTables, loc, '.bin');
  const rows = parseTable(buf, tableName);
  writeJsonAtomic(path.join(root, 'metadata', 'cache', `table-${tableName}.json`), rows);
  return rows;
}
