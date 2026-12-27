import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { resUrl } from './constants.ts';
import { fetchBuffer, type FetchFn } from './source.ts';
import { figurePortraitSpec, parsePortraitSpec, type FigureSpec } from './parse.ts';
import { writeBufferAtomic } from './fsutil.ts';

export interface StandBodyInfo {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StandPartInfo {
  x: number;
  y: number;
  ax: number;
  ay: number;
  w: number;
  h: number;
}

export interface StandInfo {
  center: [number, number];
  pivotY: number;
  bodies: Record<string, StandBodyInfo>;
  rBodies: string[];
  /** face/brow/eye/lip/blush parts with real (>2px) atlas sprites */
  parts: Record<string, StandPartInfo>;
}

export type StandsInfo = Record<string, StandInfo>;

const partCacheMap = new Map<string, Promise<Buffer>>();

function cachedBuffer(key: string, make: () => Promise<Buffer>): Promise<Buffer> {
  const cur = partCacheMap.get(key);
  if (cur) return cur;
  const p = make().catch(error => { partCacheMap.delete(key); throw error; });
  partCacheMap.set(key, p);
  return p;
}

/** Download-and-cache a static CDN binary under root/cache/stands/<stand>/<name>. */
export function getStandBinary(root: string, stand: string, name: string, fetcher: FetchFn): Promise<Buffer> {
  if (!/^[A-Za-z0-9_]{1,48}$/.test(stand) || !/^[A-Za-z0-9_]{1,32}\.webp$/.test(name)) {
    return Promise.reject(Object.assign(new Error('非法立绘资源标识。'), { status: 400 }));
  }
  const key = `bin:${stand}/${name}`;
  return cachedBuffer(key, async () => {
    const local = path.join(root, 'cache', 'stands', stand, name);
    if (fs.existsSync(local) && fs.statSync(local).size > 100) return fs.readFileSync(local);
    const rel = `chara/${stand}/${name}`;
    const buf = await fetchBuffer(fetcher, resUrl(rel), 60_000, 2);
    writeBufferAtomic(local, buf);
    return buf;
  });
}

export async function buildStandInfo(
  stand: string,
  layout: Array<Record<string, unknown>>,
  atlasFrames: Map<string, { x: number; y: number; w: number; h: number }>,
  fetcher: FetchFn,
  candidateBodies: string[] = [],
): Promise<StandInfo | null> {
  const body00 = layout.find(l => String(l.key || '').endsWith('_body00'));
  const center = layout.find(l => l.key === `${stand}_center`);
  if (!body00 || !center) return null;
  const parts: Record<string, StandPartInfo> = {};
  const posByShort: Record<string, { x: number; y: number }> = {};
  for (const l of layout) {
    const fullKey = String(l.key || '');
    if (!fullKey.startsWith(`${stand}_`)) continue;
    const short = fullKey.slice(stand.length + 1);
    const lx = Number(l.x) || 0, ly = Number(l.y) || 0;
    posByShort[short] = { x: lx, y: ly };
    if (short === 'center' || short.startsWith('body')) continue;
    const fr = atlasFrames.get(fullKey);
    if (fr && fr.w > 2 && fr.h > 2) {
      parts[short] = { x: lx, y: ly, ax: fr.x, ay: fr.y, w: fr.w, h: fr.h };
    }
  }

  const bodyNames = new Set<string>(Object.keys(posByShort).filter(k => k.startsWith('body')));
  for (const b of candidateBodies) if (/^body\d+$/.test(b)) bodyNames.add(b);
  const bodies: Record<string, StandBodyInfo> = {};
  for (const b of bodyNames) {
    try {
      const buf = await getStandBinaryProbe(stand, `${b}.webp`, fetcher);
      const meta = await sharp(buf).metadata();
      if (!meta.width || !meta.height) continue;
      const pos = posByShort[b] || posByShort.body00 || { x: 0, y: 0 };
      bodies[b] = { x: pos.x, y: pos.y, w: meta.width, h: meta.height };
    } catch { /* body absent */ }
  }
  if (!bodies.body00) return null;

  const rBodies: string[] = [];
  for (const b of Object.keys(bodies)) {
    try {
      await getStandBinaryProbe(stand, `${b}_r.webp`, fetcher);
      rBodies.push(b);
    } catch { /* not rated */ }
  }

  const eyePos = posByShort.e;
  const eyePart = parts.e;
  const pivotY = eyePos && eyePart ? eyePos.y + eyePart.h / 2 : Number(center.y) || 0;

  return {
    center: [Number(center.x) || 0, Number(center.y) || 0],
    pivotY: Math.round(pivotY),
    bodies,
    rBodies,
    parts,
  };
}

// In-memory probe cache (per process) so concurrent buildStandInfo probes dedupe.
const probeCache = new Map<string, Promise<Buffer>>();
function getStandBinaryProbe(stand: string, name: string, fetcher: FetchFn): Promise<Buffer> {
  const key = `probe:${stand}/${name}`;
  let p = probeCache.get(key);
  if (!p) {
    p = fetchBuffer(fetcher, resUrl(`chara/${stand}/${name}`), 45_000, 2);
    probeCache.set(key, p);
    p.catch(() => probeCache.delete(key));
  }
  return p;
}

export function loadStandsInfoFromMetadata(root: string): StandsInfo {
  const file = path.join(root, 'metadata', 'stands.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as StandsInfo; } catch { return {}; }
}

const inflightComposite = new Map<string, Promise<void>>();

/** Compose a standing portrait webp into library/media/portraits and return its rel file. */
export function portraitRelFile(specInput: FigureSpec | string): string {
  const spec = typeof specInput === 'string' ? parsePortraitSpec(specInput) : specInput;
  if (!spec) throw Object.assign(new Error('立绘差分标识无效。'), { status: 400 });
  const canonical = figurePortraitSpec(spec);
  const hash = crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 14);
  return `media/portraits/${spec.k.toLowerCase()}_${hash}.webp`;
}

export async function resolvePortrait(
  root: string,
  u: string,
  fetcher: FetchFn,
  standsInfo?: StandsInfo,
): Promise<{ file: string; width: number; height: number }> {
  const spec = parsePortraitSpec(u);
  if (!spec) throw Object.assign(new Error('立绘差分标识无效。'), { status: 400 });
  const rel = portraitRelFile(spec);
  const abs = path.join(root, 'library', rel);
  if (fs.existsSync(abs) && fs.statSync(abs).size > 100) {
    return { file: rel, width: 0, height: 0 };
  }

  const inflightKey = `${path.resolve(root)}|${rel}`;
  const running = inflightComposite.get(inflightKey);
  if (running) {
    await running;
    return { file: rel, width: 0, height: 0 };
  }
  const work = (async () => {
    const infoMap = standsInfo || loadStandsInfoFromMetadata(root);
    const stand = infoMap[spec.k];
    if (!stand) throw Object.assign(new Error(`未收录的立绘：${spec.k}`), { status: 404 });
    const useRBody = !!spec.rb && stand.rBodies.includes(spec.b);
    const bodyFile = `${spec.b}${useRBody ? '_r' : ''}.webp`;
    const fallbackBody = `${spec.b}.webp`;
    let bodyBuf: Buffer;
    try { bodyBuf = await getStandBinary(root, spec.k, bodyFile, fetcher); }
    catch {
      if (useRBody) bodyBuf = await getStandBinary(root, spec.k, fallbackBody, fetcher);
      else bodyBuf = await getStandBinary(root, spec.k, 'body00.webp', fetcher);
    }
    const bMeta = await sharp(bodyBuf).metadata();
    const bW = bMeta.width || stand.bodies[spec.b]?.w || 700;
    const bH = bMeta.height || stand.bodies[spec.b]?.h || 1600;
    const bPos = stand.bodies[spec.b] || stand.bodies.body00;

    const selected: Array<StandPartInfo & { input?: Buffer }> = [];
    const wanted: Array<string> = [];
    if (spec.h && stand.parts.h) wanted.push('h');
    wanted.push(stand.parts[spec.l] ? spec.l : 'r');
    wanted.push(stand.parts[spec.e] ? spec.e : 'e');
    wanted.push(stand.parts[spec.br] ? spec.br : 'b');

    let atlasBuf: Buffer | null = null;
    if (wanted.some(p => stand.parts[p])) {
      atlasBuf = await getStandBinary(root, spec.k, 'atlas.webp', fetcher);
      const seen = new Set<string>();
      for (const key of wanted) {
        const part = stand.parts[key];
        if (!part || part.w <= 2 || seen.has(key)) continue;
        seen.add(key);
        const sub = await sharp(atlasBuf).extract({ left: part.ax, top: part.ay, width: part.w, height: part.h }).png().toBuffer();
        selected.push({ ...part, input: sub });
      }
    }

    const maxRight = Math.max(bPos.x + bW, ...selected.map(s => s.x + s.w));
    const maxBottom = Math.max(bPos.y + bH, ...selected.map(s => s.y + s.h));
    const canvasW = Math.max(1, Math.ceil(maxRight)), canvasH = Math.max(1, Math.ceil(maxBottom));
    const composites: Array<{ input: Buffer; left: number; top: number }> = [{ input: bodyBuf, left: bPos.x, top: bPos.y }];
    for (const s of selected) {
      if (s.input) composites.push({ input: s.input, left: Math.round(s.x), top: Math.round(s.y) });
    }
    const out = await sharp({
      create: { width: canvasW, height: canvasH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).composite(composites).webp({ quality: 90, alphaQuality: 95 }).toBuffer();
    writeBufferAtomic(abs, out);
  })().finally(() => inflightComposite.delete(inflightKey));
  inflightComposite.set(inflightKey, work);
  await work;
  return { file: rel, width: 0, height: 0 };
}
