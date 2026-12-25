'use strict';
import { parseAddressables } from '../../dotabyss/src/addressables.ts';

export const CDN_ORIGIN = 'https://contents.techcronoss.techcross.co.jp';
export const REMOTE_PREFIX = '{RemoteLoadPath}/WebGL/';
export const LOCAL_PREFIX = '{UnityEngine.AddressableAssets.Addressables.RuntimePath}/WebGL/';
export const CATALOG_URL = CDN_ORIGIN + '/ServerData/WebGL/catalog_1.1.1.bin';

function bundleUrl(internalId: string): string | null {
  if (!internalId || !internalId.endsWith('.bundle')) return null;
  if (internalId.startsWith(REMOTE_PREFIX)) return CDN_ORIGIN + '/ServerData/WebGL/' + internalId.slice(REMOTE_PREFIX.length);
  if (internalId.startsWith(LOCAL_PREFIX)) return CDN_ORIGIN + '/ServerApp/StreamingAssets/aa/WebGL/' + internalId.slice(LOCAL_PREFIX.length);
  if (internalId.includes('ServerData/WebGL/')) return internalId.slice(internalId.indexOf('https://'));
  return null;
}

/** Parse binary catalog into key -> deduplicated bundle URLs (Remote CDN first, then ServerApp). */
export function parseCatalogKeys(input: Uint8Array): Record<string, string[]> {
  const { locations } = parseAddressables(Buffer.from(input));
  const byId = new Map<number, any>(locations.map((l: any) => [l.id, l]));
  const out: Record<string, string[]> = Object.create(null);
  for (const loc of locations) {
    if (!loc.keys?.length) continue;
    const urls: string[] = [];
    const seen = new Set<string>();
    const isCriAsset = String(loc.internalId || '').startsWith('CRIAssets/') || (loc.keys || []).some((k: any) => typeof k === 'string' && k.startsWith('CRIAssets/'));
    for (const dep of loc.dependencies || []) {
      const depLoc = byId.get(dep);
      if (!depLoc) continue;
      const isCriDep = String(depLoc.provider || '').includes('CriResourceProvider');
      if (isCriDep && !isCriAsset) continue;
      const u = bundleUrl(depLoc.internalId || '');
      if (u && !seen.has(u)) { seen.add(u); urls.push(u); }
    }
    if (!urls.length) {
      const u = bundleUrl(loc.internalId || '');
      if (u && !seen.has(u)) urls.push(u);
    }
    if (!urls.length) continue;
    // RemoteData bundles sort before ServerApp/StreamingAssets ones.
    urls.sort((a, b) => (a.includes('/ServerData/') ? 0 : 1) - (b.includes('/ServerData/') ? 0 : 1));
    for (const key of loc.keys) {
      if (typeof key !== 'string' || !key) continue;
      const list = out[key] || (out[key] = []);
      for (const u of urls) if (!list.includes(u)) list.push(u);
    }
  }
  return out;
}

/** Join wrapper MonoBehaviour bankName->_bundleName with catalog CriResourceProvider keys[1]->URL. */
export function criBankUrlMap(input: Uint8Array, banks: Record<string, string>): Record<string, string> {
  const { locations } = parseAddressables(Buffer.from(input));
  const byBundName = new Map<string, string>();
  for (const l of locations) {
    if (!String(l.provider).includes('Cri')) continue;
    const b = (l.keys || []).find((k: any) => typeof k === 'string' && /^[0-9a-f]{32}$/.test(k));
    if (!b) continue;
    const u = bundleUrl(l.internalId || '');
    if (u && u.includes('/ServerData/')) byBundName.set(b, u);
    else if (u && !byBundName.has(b)) byBundName.set(b, u);
  }
  const out: Record<string, string> = {};
  for (const [name, bund] of Object.entries(banks || {})) {
    if (byBundName.has(bund)) out[name] = byBundName.get(bund)!;
  }
  return out;
}

/** ServerData URLs of CRI wrapper AssetBundles (contain MonoBehaviour -> _bundleName map). */
export function criWrapperUrls(input: Uint8Array): string[] {
  const { locations } = parseAddressables(Buffer.from(input));
  const byId = new Map<number, any>(locations.map((l: any) => [l.id, l]));
  const out = new Set<string>();
  for (const loc of locations) {
    if (loc.provider !== 'UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider') continue;
    if (!String(loc.internalId).includes('/CRIAssets/WebGL/')) continue;
    for (const dep of loc.dependencies || []) {
      const x = byId.get(dep);
      if (x?.provider === 'UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider') {
        const u = bundleUrl(x.internalId || '');
        if (u && u.includes('/ServerData/')) out.add(u);
      }
    }
  }
  return [...out];
}

/** Keep only catalog keys needed at runtime so metadata/keys.json stays small. */
export function filterRuntimeKeys(all: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(all)) {
    if (k.includes('.aa/') || k.includes('/ac.aa/') || k.includes('/hs.aa/')) continue;
    if (
      k.startsWith('Novel/Background/') ||
      k.startsWith('Novel/Still/') ||
      k.startsWith('CRIAssets/WebGL/') ||
      k.startsWith('CRIAssets/Novel/') ||
      k.startsWith('CRIAssets/Novel.half/') ||
      k.startsWith('CRIAssets/Legekuro/') ||
      k.startsWith('Novel/Script/') ||
      (k.startsWith('Character/') && k.endsWith('.skel') && (k.startsWith('Character/st/') || k.startsWith('Character/hs/') || k.startsWith('Character/ac/'))) ||
      (k.startsWith('Character/ui/') && k.endsWith('_square_thumbnail_sp'))
    ) {
      out[k] = v.filter(u => u.includes('/ServerData/') || !u.includes('ServerApp'));
      if (!out[k].length) out[k] = v;
    }
  }
  return out;
}
