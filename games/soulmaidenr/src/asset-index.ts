import fs from 'node:fs';
import path from 'node:path';
import { gameRoot, mapsPath } from './config.ts';
import { readJson } from './source.ts';

export interface BundleEntry {
  stem: string;       // lowercase stem, e.g. 'l2dmodel_l2d_caocao'
  urlFile: string;    // exact CDN filename `<stem>_<hash>.ab`
  size: number;
  kind: string;       // 'l2d' | 'spine' | 'img' | 'audio' | 'other'
  deps: string[];     // lowercase stems of dependency bundles (excluding shaders)
  prefab: string;     // lowercase main prefab filename in bundle (if any)
}

interface RawIndex { version: number; bundles: any[][]; assets: Record<string, string[]> }

export interface ModelResolution {
  token: string;        // cleaned token without #H
  hadH: boolean;        // original token had #H (DMM uncensored)
  kind: 'l2d' | 'spine';
  bundleStem: string;
  mainAsset: string;
  deps: string[];
}

export interface ImageResolution {
  token: string;
  bundleStem: string;
  assetName: string;
  ext: string;          // '.png' or '.jpg'
}

export class AssetIndex {
  bundles = new Map<string, BundleEntry>();
  assets = new Map<string, string[]>();
  private modelCache = new Map<string, ModelResolution | null>();
  private imageCache = new Map<string, ImageResolution | null>();
  private audioCache = new Map<string, string | null>();

  constructor(root?: string) {
    const files: string[] = [path.join(gameRoot(), 'src', 'bundle-index.json')];
    if (root) files.push(path.join(root, 'metadata', 'soulmaidenr-index.json'));
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as RawIndex;
        this.applyRaw(raw);
      } catch { /* ignore malformed refresh cache */ }
    }
  }

  private applyRaw(raw: RawIndex): void {
    for (const row of raw.bundles || []) {
      const [stem, urlFile, size, kind, deps, prefab] = row;
      this.bundles.set(String(stem).toLowerCase(), { stem: String(stem).toLowerCase(), urlFile, size: Number(size) || 0, kind, deps: deps || [], prefab: prefab || '' });
    }
    for (const [k, stems] of Object.entries(raw.assets || {})) {
      const cur = this.assets.get(k.toLowerCase()) || [];
      for (const s of stems) if (!cur.includes(s)) cur.push(s);
      this.assets.set(k.toLowerCase(), cur);
    }
  }

  hasBundle(stem: string): boolean {
    return this.bundles.has(stem.toLowerCase());
  }

  getBundle(stem: string): BundleEntry | undefined {
    return this.bundles.get(stem.toLowerCase());
  }

  /** Collect a bundle plus all transitive dependencies (main bundle first). */
  collectFiles(stems: string[]): Array<{ stem: string; urlFile: string }> {
    const seen = new Set<string>();
    const out: Array<{ stem: string; urlFile: string }> = [];
    const visit = (s: string) => {
      const key = s.toLowerCase();
      if (seen.has(key) || key === 'shaders') return;
      seen.add(key);
      const b = this.bundles.get(key);
      if (!b) return;
      out.push({ stem: b.stem, urlFile: b.urlFile });
      for (const d of b.deps) visit(d);
    };
    for (const s of stems) visit(s);
    return out;
  }

  /** Split a `Character*` slot value which may contain multiple candidates separated by `|`. */
  modelTokensFromField(value: string): string[] {
    return String(value || '').split(/[|]+/).map(s => s.trim()).filter(Boolean);
  }

  resolveModel(rawToken: string): ModelResolution | null {
    const cacheKey = String(rawToken || '').trim().toLowerCase();
    if (this.modelCache.has(cacheKey)) return this.modelCache.get(cacheKey)!;
    const hadH = String(rawToken || '').includes('#H');
    let t = String(rawToken || '').split('#')[0].trim().toLowerCase();
    if (!t || t === 'heiping') { this.modelCache.set(cacheKey, null); return null; }
    // Strip optional paths
    t = t.split('/').pop() || t;
    const candidates: string[] = [];
    const push = (s: string) => { if (s && !candidates.includes(s)) candidates.push(s); };
    const baseWithPrefix = t.startsWith('l2d_') || t.startsWith('sp_') || t.startsWith('l2d_h_') ? [t] : [t, 'l2d_' + t];
    for (const bt of baseWithPrefix) {
      if (hadH) {
        push(`h_l2dmodel_${bt}`);
        push(`l2dmodel_${bt}`);
      } else {
        push(`l2dmodel_${bt}`);
        push(`h_l2dmodel_${bt}`);
      }
      push(`l2d_${bt}`);
    }
    // Also exact t if already l2dmodel_ stem
    if (t.startsWith('l2dmodel_') || t.startsWith('h_l2dmodel_')) push(t);

    let found: ModelResolution | null = null;
    for (const stem of candidates) {
      const b = this.bundles.get(stem);
      if (!b || (b.kind !== 'l2d' && b.kind !== 'spine')) continue;
      // Prefer H bundle when #H requested, avoid H bundle when not #H unless nothing else exists.
      if (!hadH && b.stem.startsWith('h_') && candidates.some(c => !c.startsWith('h_') && this.bundles.has(c) && this.bundles.get(c)!.kind === b.kind)) continue;
      const modelKind: 'l2d' | 'spine' = b.kind === 'spine' ? 'spine' : 'l2d';
      found = {
        token: t,
        hadH,
        kind: modelKind,
        bundleStem: b.stem,
        mainAsset: b.prefab || '',
        deps: b.deps,
      };
      break;
    }
    this.modelCache.set(cacheKey, found);
    return found;
  }

  /** Resolve a background token (possibly `token|x|y` or `heiping`) to a Texture2D bundle + asset name. */
  resolveImage(rawToken: string, preferH = false): ImageResolution | null {
    const cacheKey = `${preferH ? 'H:' : ''}${String(rawToken || '').trim().toLowerCase()}`;
    if (this.imageCache.has(cacheKey)) return this.imageCache.get(cacheKey)!;
    const hadH = String(rawToken || '').includes('#H');
    let t = String(rawToken || '').split('|')[0].split('#')[0].trim();
    t = t.split('/').pop() || t;
    const stem = t.toLowerCase();
    const result = this.resolveImageStem(stem, hadH || preferH);
    this.imageCache.set(cacheKey, result);
    return result;
  }

  resolveImageStem(stem: string, preferH: boolean): ImageResolution | null {
    if (!stem) return null;
    const exts = ['.png', '.jpg', '.jpeg'];
    for (const ext of exts) {
      const key = stem + ext;
      const bundlesForAsset = (this.assets.get(key) || []).slice();
      // Sort so preferred source comes first
      bundlesForAsset.sort((a, b) => {
        const score = (s: string) => {
          const h = s.startsWith('h_') ? 1 : 0;
          return preferH ? (h ? 0 : 1) : (h ? 1 : 0);
        };
        return score(a) - score(b);
      });
      if (bundlesForAsset.length) {
        return { token: stem, bundleStem: bundlesForAsset[0], assetName: stem + ext, ext: ext === '.png' ? '.png' : '.jpg' };
      }
    }
    // Bundle-name fallback for images whose manifest asset name differs slightly
    for (const bstem of (preferH ? [`h_halltexture_${stem}`, `alltexture_${stem}`] : [`alltexture_${stem}`, `h_halltexture_${stem}`])) {
      const b = this.bundles.get(bstem);
      if (b) return { token: stem, bundleStem: b.stem, assetName: stem, ext: '.png' };
    }
    return null;
  }

  /** Resolve any audio token (voice, sfx, BGM) to a bundle stem. */
  resolveAudio(rawToken: string): string | null {
    const t0 = String(rawToken || '').trim();
    if (!t0 || t0.toLowerCase() === 'stop') return null;
    const ck = t0.toLowerCase();
    if (this.audioCache.has(ck)) return this.audioCache.get(ck)!;
    let stem: string | null = null;
    const mBgm = /^Story_BG_(\d+)$/i.exec(t0);
    if (mBgm) {
      const bn = `audio_story_bgm_${mBgm[1].padStart(2, '0')}`;
      if (this.bundles.has(bn)) stem = bn;
    }
    if (!stem) {
      const byAsset = this.assets.get(ck + '.ogg');
      if (byAsset && byAsset.length) stem = byAsset[0];
    }
    if (!stem) {
      for (const cand of [`audio_${ck}`, `audio_bgm_${ck}`, `audio_se_${ck}`]) {
        if (this.bundles.has(cand)) { stem = cand; break; }
      }
    }
    this.audioCache.set(ck, stem);
    return stem;
  }
}

let cachedIndex: AssetIndex | null = null;
export function getAssetIndex(root?: string): AssetIndex {
  if (!root) {
    if (!cachedIndex) cachedIndex = new AssetIndex();
    return cachedIndex;
  }
  const runtimeIndexFile = path.join(root, 'metadata', 'soulmaidenr-index.json');
  const key = root + '|' + (fs.existsSync(runtimeIndexFile) ? fs.statSync(runtimeIndexFile).mtimeMs : 0);
  if (!cachedIndex || (cachedIndex as AssetIndex & { __key?: string }).__key !== key) {
    const idx = new AssetIndex(root) as AssetIndex & { __key?: string };
    idx.__key = key;
    cachedIndex = idx;
  }
  return cachedIndex;
}

/** Runtime maps bundled into seed/metadata for StoryPlayer & media-resolve convenience. */
export interface RuntimeMaps {
  version: number;
  models?: Record<string, unknown>;
}

export function readMaps(root: string): RuntimeMaps {
  return readJson<RuntimeMaps>(mapsPath(root), { version: 1 });
}
