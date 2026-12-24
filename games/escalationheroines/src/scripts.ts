import fs from 'node:fs';
import path from 'node:path';
import { mapLimit, readJson, writeJson, fetchBundle, ManifestData } from './source.ts';
import { runPython } from './unity.ts';

export interface ScriptRecord {
  bundle: string;
  scripts: Array<{ name: string; data: any }>;
}

export function scriptCacheFile(root: string, bundle: string) {
  return path.join(root, 'cache/scripts', `${bundle}.json`);
}

export function scriptBundleFor(name: string) {
  const match = /^adv_(char|main|event|other|op|tutorial)_(\d+)_/.exec(name);
  if (match) return `bundle_scenarioscript_${match[1]}_${match[2]}`;
  return '';
}

export function scenarioBundles(manifest: ManifestData) {
  return [...manifest.byName.keys()].filter(name => name.startsWith('bundle_scenarioscript_')).sort();
}

export async function extractScriptBundles(
  root: string,
  manifest: ManifestData,
  bundles: string[],
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>,
  onProgress?: (done: number, total: number) => void
) {
  const missing = bundles.filter(bundle => !fs.existsSync(scriptCacheFile(root, bundle)));
  if (!missing.length) return;
  const ready: Array<{ file: string; name: string }> = [];
  let finished = 0;
  await mapLimit(missing, 6, async bundle => {
    try {
      const fetched = await fetchBundle(root, manifest, bundle, fetchResource);
      ready.push({ file: fetched.file, name: bundle });
    } catch {
      // Missing or broken optional scenario bundles are handled by catalog stats.
    }
    finished++;
    if (onProgress && finished % 10 === 0) onProgress(finished, missing.length);
  });
  const outDir = path.join(root, 'cache/scripts');
  fs.mkdirSync(outDir, { recursive: true });
  for (let index = 0; index < ready.length; index += 20) {
    const chunk = ready.slice(index, index + 20);
    const result = await runPython('unity_export.py', { action: 'scripts_extract', files: chunk, outDir }, { timeoutMs: 600000 });
    if (result?.error) throw new Error(result.error);
    onProgress?.(Math.min(missing.length, finished + index + chunk.length), missing.length);
  }
}

export function readScriptBundle(root: string, bundle: string): ScriptRecord | null {
  const cached = readJson(scriptCacheFile(root, bundle), null);
  if (cached && Array.isArray(cached.scripts)) return cached;
  return null;
}

export async function ensureScriptBundle(
  root: string,
  manifest: ManifestData,
  bundle: string,
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>
) {
  let cached = readScriptBundle(root, bundle);
  if (cached) return cached;
  if (!manifest.byName.has(bundle)) throw new Error(`剧本资源不在清单中：${bundle}`);
  await extractScriptBundles(root, manifest, [bundle], fetchResource);
  cached = readScriptBundle(root, bundle);
  if (!cached) throw new Error(`剧本解包失败：${bundle}`);
  return cached;
}

export async function ensureScript(
  root: string,
  manifest: ManifestData,
  story: any,
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>
) {
  const bundle = String(story.sourceBundle || scriptBundleFor(String(story.id || story.fileName || '')));
  if (!bundle) throw new Error(`无法定位剧本资源：${story.id}`);
  const record = await ensureScriptBundle(root, manifest, bundle, fetchResource);
  const found = record.scripts.find((script: any) => String(script.name) === String(story.id))
    || record.scripts.find((script: any) => String(script.data?.FileName || '') === String(story.id));
  if (!found) throw new Error(`剧本内容不存在：${story.id}`);
  return found.data;
}

export async function saveScriptCache(root: string, bundle: string, record: any) {
  writeJson(scriptCacheFile(root, bundle), record);
}
