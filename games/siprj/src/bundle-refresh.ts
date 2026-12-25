import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { APP_RV } from './constants.ts';
import { pythonPath, readJsonFile, writeAtomic, writeJsonFile, type SiprjRuntimeConfig } from './source.ts';
import { setRuntimeAppRv, appRvToAppV } from './crypto.ts';

const CATALOG_PARSER = path.resolve(import.meta.dirname, '../python/parse_catalog.py');

export function appRvToVersion(appRv: string): string {
  const m = /^v?(\d+\.\d+\.\d+)/.exec(appRv);
  return m ? m[1] : '2.14.0';
}

export function applyRuntimeConfig(root: string): SiprjRuntimeConfig {
  const cfg = readJsonFile<SiprjRuntimeConfig>(path.join(root, 'metadata/runtime-config.json'), {});
  if (cfg.appRv) setRuntimeAppRv(cfg.appRv);
  return cfg;
}

/**
 * Refresh Addressables binary catalog → metadata/bundles.json + runtime-config.json.
 * Uses the tiny .hash sidecar to skip re-downloading the 15MB catalog when unchanged.
 * On failure it throws; callers doing background sync should catch and fall back to existing maps.
 */
export async function refreshBundleMap(
  root: string,
  options: { fetchResource?: typeof fetch; appRv?: string; force?: boolean } = {},
): Promise<{ updated: boolean; appRv: string; keys: number; reason?: string }> {
  const fetchRes = options.fetchResource || fetch;
  const existingCfg = readJsonFile<SiprjRuntimeConfig>(path.join(root, 'metadata/runtime-config.json'), {});
  const appRv = options.appRv || existingCfg.appRv || APP_RV;
  const version = appRvToVersion(appRv);
  const appV = appRvToAppV(appRv);
  const cdnWebglRoot = `https://cdn.app.siprj.com/${appRv}/Addressables/WebGL/`;
  const catalogUrl = `${cdnWebglRoot}catalog_${version}.bin`;

  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  const localCatalog = path.join(root, `metadata/catalog_${version}.bin`);
  const localHashFile = path.join(root, 'metadata/catalog.hash');
  const outMapFile = path.join(root, 'metadata/bundles.json');

  let remoteHash = '';
  try {
    const hr = await fetchRes(`${cdnWebglRoot}catalog_${version}.hash`, { signal: AbortSignal.timeout(20000) });
    if (hr.ok) {
      const text = (await hr.text()).trim();
      if (/^[0-9a-z]{16,64}$/i.test(text)) remoteHash = text;
    }
  } catch { /* .hash optional */ }

  const localHash = fs.existsSync(localHashFile) ? fs.readFileSync(localHashFile, 'utf8').trim() : '';
  if (!options.force && remoteHash && remoteHash === localHash && fs.existsSync(outMapFile) && existingCfg.appRv === appRv) {
    setRuntimeAppRv(appRv);
    writeJsonFile(path.join(root, 'metadata/runtime-config.json'), {
      ...existingCfg, appRv, appV, cdnWebglRoot, catalogUrl, updatedAt: new Date().toISOString(),
    });
    return { updated: false, appRv, keys: 0, reason: 'hash unchanged' };
  }

  const cr = await fetchRes(catalogUrl, { signal: AbortSignal.timeout(180000) });
  if (!cr.ok) throw new Error(`catalog 下载失败 HTTP ${cr.status}: ${catalogUrl}`);
  const buf = Buffer.from(await cr.arrayBuffer());
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const useHash = remoteHash || sha1;
  writeAtomic(localCatalog, buf);
  writeAtomic(localHashFile, useHash);

  const tmpOut = `${outMapFile}.tmp`;
  const py = (() => { try { return pythonPath(); } catch { return 'python'; } })();
  const r = spawnSync(py, ['-X', 'utf8', CATALOG_PARSER, localCatalog, tmpOut], { encoding: 'utf8', windowsHide: true, timeout: 300000 });
  if (r.status !== 0 || !fs.existsSync(tmpOut)) {
    // Fallback to plain 'python' if venv python failed for any reason.
    const r2 = spawnSync('python', ['-X', 'utf8', CATALOG_PARSER, localCatalog, tmpOut], { encoding: 'utf8', windowsHide: true, timeout: 300000 });
    if (r2.status !== 0 || !fs.existsSync(tmpOut)) {
      throw new Error(`parse_catalog.py 失败: ${(r.stderr || r2.stderr || r.error?.message || '').slice(0, 400)}`);
    }
  }
  const parsed = JSON.parse(fs.readFileSync(tmpOut, 'utf8')) as Record<string, string[]>;
  fs.rmSync(tmpOut, { force: true });
  writeJsonFile(outMapFile, parsed);

  const cfg: SiprjRuntimeConfig = { appRv, appV, cdnWebglRoot, catalogUrl, updatedAt: new Date().toISOString() };
  writeJsonFile(path.join(root, 'metadata/runtime-config.json'), cfg);
  setRuntimeAppRv(appRv);
  return { updated: true, appRv, keys: Object.keys(parsed).length };
}
