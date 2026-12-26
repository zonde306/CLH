// Pure path helpers shared by Node backend and browser viewer (no node imports here).

export function slug(value: unknown): string {
  const s = String(value ?? '').trim();
  const clean = s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  // Pure ASCII slugs stay short and readable; anything with non-ASCII gets a hash suffix to avoid collisions.
  if (clean && !/[^\x20-\x7E]/.test(s)) return clean;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (clean || 'x') + '_' + h.toString(16).padStart(8, '0');
}

export function spineBase(bundle: string, asset: string): string {
  return `media/spine/${slug(bundle)}/${slug(asset)}/${slug(asset)}`;
}

export function spineJsonRel(bundle: string, asset: string): string {
  return spineBase(bundle, asset) + '.json';
}

export function spineAtlasRel(bundle: string, asset: string): string {
  return spineBase(bundle, asset) + '.atlas';
}

export function spineInfoRel(bundle: string, asset: string): string {
  return spineBase(bundle, asset) + '.info.json';
}

export function imageRel(kind: string, bundle: string, asset: string): string {
  const group = kind === 'bg' ? 'bg' : kind === 'cg' ? 'cg' : 'img';
  return `media/${group}/${slug(bundle)}/${slug(asset)}.png`;
}

export function audioRel(kind: string, bundle: string, clip: string): string {
  const group = kind === 'bgm' ? 'bgm' : 'voice';
  return `media/${group}/${slug(bundle)}/${slug(clip)}.m4a`;
}

export function iconRel(key: string): string {
  return `icons/${slug(key)}.png`;
}

export function joinUrl(root: string, rel: string): string {
  const base = root.endsWith('/') ? root : root + '/';
  return base + String(rel).split('/').map(encodeURIComponent).join('/');
}

/** Split `<bundle>/<asset>` using longest known bundle filename prefix (case-insensitive). */
export function splitBundleAsset(input: string, bundleNames: Iterable<string>): { bundle: string; asset: string } | null {
  const text = String(input || '').trim().replace(/^\/+|\/+$/g, '');
  if (!text) return null;
  const lower = text.toLowerCase();
  let best: string | null = null;
  for (const b of bundleNames) {
    const bl = b.toLowerCase();
    if (lower === bl) return { bundle: b, asset: '' };
    if (lower.startsWith(bl + '/') && (!best || b.length > best.length)) best = b;
  }
  if (best) return { bundle: best, asset: text.slice(best.length + 1) };
  const idx = text.lastIndexOf('/');
  if (idx <= 0 || idx === text.length - 1) return null;
  return { bundle: text.slice(0, idx), asset: text.slice(idx + 1) };
}
