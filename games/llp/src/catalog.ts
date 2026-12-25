import fs from 'node:fs';
import path from 'node:path';
import { PACKAGES, getPackageManifest, buildAdvMap, type ParsedManifest } from './manifest.ts';
import { ensureBundle, readJsonFile, writeJsonFile } from './source.ts';
import { runPythonOnce } from './unity.ts';
import { compileLlpData, type Tables } from './story.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';

const TABLE_NAMES = [
  'sys_ship', 'sys_avatar', 'sys_dialog', 'sys_dialog_group', 'sys_fate_cg',
  'sys_guide', 'sys_guide_story', 'sys_slg_tunnel', 'sys_npcbuild_tips',
];

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim();
  return /^(?:main|ch\d{1,4})$/.test(s) ? s : null;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (!['all', 'portraits', 'cg', 'stories', 'voices'].includes(s)) throw new Error(`不支持的下载范围：${s}`);
  return s;
}

function preserveLocalState(prev: any, next: any) {
  if (!prev || !Array.isArray(prev.characters)) return;
  const prevById = new Map(prev.characters.map((c: any) => [c.id, c]));
  for (const ch of next.characters) {
    const old: any = prevById.get(ch.id);
    if (!old) continue;
    if (old.icon) ch.icon = old.icon;
    if (old.collected) ch.collected = true;
    const oldPortraits = new Map<string, any>((old.portraits || []).map((p: any) => [p.u, p]));
    for (const p of ch.portraits) {
      const op = oldPortraits.get(p.u);
      if (op) {
        if (op.file) p.file = op.file;
        if (op.video) p.video = op.video;
      }
    }
    const oldCg = new Map<string, any>((old.cg || []).map((c: any) => [c.u, c]));
    for (const c of ch.cg) {
      const oc = oldCg.get(c.u);
      if (oc?.file) c.file = oc.file;
    }
    const oldVoices = new Map<string, any>((old.voices || []).map((v: any) => [v.tag, v]));
    for (const v of ch.voices) {
      const ov = oldVoices.get(v.tag);
      if (ov?.file) v.file = ov.file;
    }
  }
}

/** Fetch latest YooAsset manifests + tables from public CDN, compile all JP stories and asset maps. */
export async function syncCatalog(
  root: string,
  fetchResource: (url: string, init?: RequestInit) => Promise<Response> = fetchModuleResource as any,
  options: { force?: boolean; progress?: (message: string) => void } = {},
) {
  const progress = options.progress || (() => {});
  progress('正在获取 YooAsset 资源清单（DefaultPackage / LangPackage / RawFilePackage）…');
  const manifests: Record<string, ParsedManifest> = {};
  const versions: Record<string, string> = {};
  for (const p of PACKAGES) {
    const m = await getPackageManifest(root, p, fetchResource as any, { force: options.force });
    manifests[p] = m;
    versions[p] = m.pkgver;
  }
  const adv = buildAdvMap(manifests, versions);
  progress('正在下载数据表与多语言文本 bundle…');
  const [dataBundle, lanBundle] = await Promise.all([
    ensureBundle(root, adv.dataUrl, fetchResource as any),
    ensureBundle(root, adv.lanJpUrl, fetchResource as any),
  ]);
  progress('正在解压数据表与 lan_Jp 文本…');
  const parsedDir = path.join(root, 'cache/parsed');
  const py = await runPythonOnce(
    { command: 'tables', dataBundle, lanBundle, outDir: parsedDir, tables: TABLE_NAMES },
    { timeoutMs: 300000 },
  );
  const tables: Record<string, any[]> = {};
  for (const name of TABLE_NAMES) {
    tables[name] = readJsonFile<any[]>(path.join(parsedDir, 'tables', `${name}.json`), []) || [];
  }
  const lan: Record<string, string> = readJsonFile<Record<string, string>>(py.lanPath, {}) || {};

  progress('正在编译日文剧本与角色目录…');
  const typedTables: Tables = {
    sys_ship: tables.sys_ship || [],
    sys_avatar: tables.sys_avatar || [],
    sys_dialog: tables.sys_dialog || [],
    sys_dialog_group: tables.sys_dialog_group || [],
    sys_fate_cg: tables.sys_fate_cg || [],
    sys_guide: tables.sys_guide || [],
    sys_guide_story: tables.sys_guide_story || [],
    sys_slg_tunnel: tables.sys_slg_tunnel || [],
    sys_npcbuild_tips: tables.sys_npcbuild_tips || [],
  };
  const compiled = compileLlpData(typedTables, lan, adv, root);
  // Save adv-map AFTER compileLlpData so actors/actorStatic lookup is persisted for media-resolve.
  writeJsonFile(path.join(root, 'metadata/adv-map.json'), adv);

  const prev = readJsonFile(path.join(root, 'library/index.json'), null);
  preserveLocalState(prev, compiled.index);
  for (const entry of compiled.index.stories) {
    const prevEntry = prev?.stories?.find((s: any) => s.id === entry.id);
    if (prevEntry?.voiceSaved != null) entry.voiceSaved = prevEntry.voiceSaved;
  }

  const storyDir = path.join(root, 'library/stories');
  fs.mkdirSync(storyDir, { recursive: true });
  for (const [id, doc] of Object.entries(compiled.storyDocs)) {
    writeJsonFile(path.join(storyDir, `${id}.json`), doc);
  }
  writeJsonFile(path.join(root, 'metadata/catalog.json'), compiled.catalog);
  writeJsonFile(path.join(root, 'library/index.json'), compiled.index);
  progress(`完成：${compiled.index.characters.length - 1} 位角色，${compiled.index.stories.length} 篇日文剧本。`);
  return compiled.index;
}

export function buildSeedFiles(root: string): Record<string, unknown> {
  const files: Record<string, unknown> = {
    'metadata/catalog.json': readJsonFile(path.join(root, 'metadata/catalog.json'), {}),
    'library/index.json': readJsonFile(path.join(root, 'library/index.json'), { characters: [], stories: [] }),
    'metadata/adv-map.json': readJsonFile(path.join(root, 'metadata/adv-map.json'), {}),
  };
  const storyDir = path.join(root, 'library/stories');
  if (fs.existsSync(storyDir)) {
    for (const name of fs.readdirSync(storyDir).sort()) {
      if (name.endsWith('.json')) files[`library/stories/${name}`] = readJsonFile(path.join(storyDir, name), {});
    }
  }
  return files;
}
