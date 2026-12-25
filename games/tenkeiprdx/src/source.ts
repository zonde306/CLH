import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bundleUrl } from './config';
import { runUnity } from './unity';

export type FetchResource = (url: string, init?: RequestInit) => Promise<Response>;

export interface CatalogMeta {
  sceneAssets: Record<string, string>;
  itemIndex: Record<string, { rel: string }>;
  voiceAdventure: Record<string, string>;
  voiceCharacter: Record<string, string>;
  spineById: Record<string, { rel: string }>;
  [k: string]: unknown;
}

export function hashRel(rel: string): string {
  return crypto.createHash('sha256').update(rel).digest('hex').slice(0, 24);
}

export function isSafeRel(rel: unknown): boolean {
  return (
    typeof rel === 'string' &&
    rel.length > 5 &&
    rel.length < 400 &&
    rel.endsWith('.bundle') &&
    /^[A-Za-z0-9_/.-]+$/.test(rel) &&
    !rel.includes('..')
  );
}

export function writeJsonAtomic(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class MediaSource {
  readonly root: string;
  private readonly fetchResource: FetchResource;
  private metaCache: { mtime: number; data: CatalogMeta } | null = null;
  private readonly inflightBundles = new Map<string, Promise<string>>();
  private readonly inflightExports = new Map<string, Promise<unknown>>();
  private readonly voiceMapCache = new Map<string, Record<string, string>>();

  constructor(root: string, fetchResource: FetchResource) {
    this.root = path.resolve(root);
    this.fetchResource = fetchResource;
  }

  meta(): CatalogMeta {
    const file = path.join(this.root, 'metadata', 'catalog.json');
    if (!fs.existsSync(file)) {
      // SAFETY: callers only read map fields which are all provided as empty objects here.
      const empty = { spineById: {}, sceneAssets: {}, itemIndex: {}, voiceAdventure: {}, voiceCharacter: {} } as unknown as CatalogMeta;
      return empty;
    }
    const st = fs.statSync(file);
    if (this.metaCache && this.metaCache.mtime === st.mtimeMs) return this.metaCache.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as CatalogMeta;
    this.metaCache = { mtime: st.mtimeMs, data };
    return data;
  }

  ensureBundle(rel: string): Promise<string> {
    if (!isSafeRel(rel)) return Promise.reject(new Error(`非法 bundle 路径: ${String(rel).slice(0, 80)}`));
    const existing = this.inflightBundles.get(rel);
    if (existing) return existing;
    const task = this.downloadBundle(rel).finally(() => this.inflightBundles.delete(rel));
    this.inflightBundles.set(rel, task);
    return task;
  }

  private async downloadBundle(rel: string): Promise<string> {
    const hash = hashRel(rel);
    const dir = path.join(this.root, 'cache', 'bundles', hash.slice(0, 2));
    const file = path.join(dir, `${hash}.bundle`);
    if (fs.existsSync(file) && fs.statSync(file).size > 64) return file;
    fs.mkdirSync(dir, { recursive: true });
    const res = await this.fetchResource(bundleUrl(rel), { signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error(`CDN 下载失败 HTTP ${res.status}: ${rel.slice(0, 120)}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 64 || buf.toString('latin1', 0, 7) !== 'UnityFS') {
      throw new Error(`非 UnityFS 文件 (${buf.length}B): ${rel.slice(0, 100)}`);
    }
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
    return file;
  }

  /** Export an audio bundle once and return tag -> library-relative file path map. */
  async voiceBundleClips(rel: string, subdir = 'voice'): Promise<Record<string, string>> {
    const key = `${subdir}:${rel}`;
    const hit = this.voiceMapCache.get(key);
    if (hit) return hit;
    const hash = hashRel(rel);
    const outDir = path.join(this.root, 'library', 'media', subdir, hash);
    const relDir = `media/${subdir}/${hash}`;
    const res = await runUnity<{ clips: Record<string, string>; files: string[] }>({
      op: 'export_audio',
      bundle: await this.ensureBundle(rel),
      outDir,
      relDir,
    });
    if (!res.clips || !Object.keys(res.clips).length) throw new Error(`语音包无音频: ${rel.slice(0, 80)}`);
    this.voiceMapCache.set(key, res.clips);
    return res.clips;
  }

  private dedupeExport<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.inflightExports.get(key);
    if (hit) return hit as Promise<T>;
    const p = fn().finally(() => this.inflightExports.delete(key));
    this.inflightExports.set(key, p as Promise<unknown>);
    return p;
  }

  async resolveSpine(rel: string): Promise<{ skel: string; atlas: string; dir: string; textures: string[] }> {
    if (!isSafeRel(rel)) throw new Error('非法立绘 bundle 路径');
    return this.dedupeExport(`spine:${rel}`, async () => {
      const hash = hashRel(rel);
      return runUnity({
        op: 'export_spine',
        bundle: await this.ensureBundle(rel),
        outDir: path.join(this.root, 'library', 'media', 'spine', hash),
        relDir: `media/spine/${hash}`,
      });
    });
  }

  async resolveImage(rel: string): Promise<{ file: string; width?: number; height?: number }> {
    if (!isSafeRel(rel)) throw new Error('非法图片 bundle 路径');
    return this.dedupeExport(`img:${rel}`, async () => {
      const hash = hashRel(rel);
      return runUnity({
        op: 'export_image',
        bundle: await this.ensureBundle(rel),
        outDir: path.join(this.root, 'library', 'media', 'img', hash),
        relDir: `media/img/${hash}`,
      });
    });
  }

  async resolveAudio(rel: string, subdir = 'bgm'): Promise<{ file: string }> {
    if (!isSafeRel(rel)) throw new Error('非法音频 bundle 路径');
    const clips = await this.voiceBundleClips(rel, subdir);
    const first = Object.values(clips)[0];
    if (!first) throw new Error('音频包为空');
    return { file: first };
  }

  /** Handle /api/media-resolve?k=...&u=...&s=...&c=... (or POST body). */
  async resolveRequest(params: URLSearchParams): Promise<{ status: number; body: unknown }> {
    const kind = params.get('k') || '';
    const u = params.get('u') || '';
    const s = params.get('s') || '';
    const c = params.get('c') || '';
    const meta = this.meta();
    try {
      if (kind === 'spine') {
        // u may be a bundle rel or a modelId
        const rel = isSafeRel(u) ? u : meta.spineById?.[u]?.rel;
        if (!rel) return { status: 404, body: { error: `找不到立绘资源 ${u}` } };
        return { status: 200, body: await this.resolveSpine(rel) };
      }
      if (kind === 'image') {
        const rel = isSafeRel(u) ? u : meta.sceneAssets?.[u] || meta.sceneAssets?.[`se:${u.toLowerCase()}`];
        if (!rel) return { status: 404, body: { error: `找不到图片资源 ${u}` } };
        return { status: 200, body: await this.resolveImage(rel) };
      }
      if (kind === 'voice') {
        // u = adventure voice tag, s = scene sid, r = explicit bundle rel (preferred when given)
        const explicitRel = params.get('r') || '';
        let rel = isSafeRel(explicitRel) ? explicitRel : isSafeRel(u) ? u : meta.voiceAdventure?.[s] || meta.voiceAdventure?.[String(toNum(s))];
        if (rel) {
          const clips = await this.voiceBundleClips(rel, 'voice');
          if (!u || clips[u]) return { status: 200, body: { file: clips[u] || Object.values(clips)[0] } };
        }
        // Fallback: try scene bundle mapping (covers wrong explicit rel / sibling scene numbering)
        const altRel = meta.voiceAdventure?.[s];
        if (altRel && altRel !== rel) {
          const clips = await this.voiceBundleClips(altRel, 'voice');
          if (!u || clips[u]) return { status: 200, body: { file: clips[u] || Object.values(clips)[0] } };
        }
        return { status: 404, body: { error: `语音 ${u} 在场景 ${s} 语音包中不存在` } };
      }
      if (kind === 'cvoice') {
        const charId = s || u;
        const tag = c || (s ? u : '');
        const rel = isSafeRel(u) && u.endsWith('.bundle') ? u : meta.voiceCharacter?.[charId];
        if (!rel) return { status: 404, body: { error: `找不到角色语音包 charId=${charId}` } };
        const clips = await this.voiceBundleClips(rel, 'charvoice');
        if (params.get('all') === '1') return { status: 200, body: { clips, count: Object.keys(clips).length } };
        const file = tag && clips[tag] ? clips[tag] : Object.values(clips)[0];
        if (!file) return { status: 404, body: { error: `角色语音 tag 不存在: ${tag}` } };
        return { status: 200, body: { file, tag } };
      }
      if (kind === 'bgm' || kind === 'se') {
        const rel = isSafeRel(u) ? u : meta.sceneAssets?.[u] || meta.sceneAssets?.[`${kind}:${u.toLowerCase()}`] || meta.sceneAssets?.[u.toLowerCase()];
        if (!rel) return { status: 404, body: { error: `找不到音频资源 ${u}` } };
        return { status: 200, body: await this.resolveAudio(rel, kind) };
      }
      return { status: 400, body: { error: `未知媒体类型 k=${kind}` } };
    } catch (e) {
      return { status: 502, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
}

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}
