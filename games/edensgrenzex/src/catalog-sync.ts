import fs from 'node:fs';
import path from 'node:path';
import { downloadUrls } from '../../../app/download.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import {
  bundleUrlFor, decryptSetting, fetchAssetVersions, isUnityFs, packBodyPath,
  readAssetVersions, readJson, wrapFetchWithUa, writeAssetVersions, writeJson
} from './source.ts';
import { runPython } from './unity.ts';
import { readCatalog, writeCatalog, storyCategory } from './catalog.ts';

function publicStorySummary(item: any) {
  return {
    id: item.key,
    key: item.key,
    title: item.title,
    category: storyCategory(item),
    categoryLabel: item.categoryLabel,
    tags: item.tags,
    dialogue: item.dialogue || 0,
    complete: item.complete !== false,
    cgNames: Array.isArray(item.cgNames) ? item.cgNames : []
  };
}

export function buildCatalogFromTables(versions: Record<string, string>, tablesData: any, summary: any, settingVer: string) {
  const { tables } = tablesData;
  const allDialogBg: string[] = [];
  for (const key of Object.keys(versions)) {
    if (key.startsWith('patchres/bg/dialogbg/')) allDialogBg.push(key.slice('patchres/bg/dialogbg/'.length));
  }
  const bgNameByLower = new Map<string, string>();
  for (const name of allDialogBg) bgNameByLower.set(name.toLowerCase(), name);

  const bgAssetFor = (name: string) => {
    const canonical = bgNameByLower.get(name.toLowerCase()) || name;
    const dialogKey = `PatchRes/BG/DialogBG/${canonical}`;
    if (bundleUrlFor(versions, dialogKey)) return { name: canonical, key: dialogKey };
    const battleKey = `PatchRes/BG/BattleBG/${name}`;
    if (bundleUrlFor(versions, battleKey)) return { name, key: battleKey };
    return null;
  };

  const roleCg = new Map<string, string[]>();
  const skinCg = new Map<string, string[]>();
  for (const row of tables.cg_pic || []) {
    const page = String(row.page || '').trim();
    const cid = String(row.id || '').trim();
    if (page !== '角色' && page !== 'SKIN') continue;
    if (!cid) continue;
    const target = page === '角色' ? roleCg : skinCg;
    if (!target.has(cid)) target.set(cid, []);
    const list = target.get(cid)!;
    for (const [field, value] of Object.entries(row)) {
      if (!field.startsWith('cg_pic') || typeof value !== 'string' || !value.trim()) continue;
      for (const part of value.split('/')) {
        const name = part.trim();
        if (name.startsWith('cg_') && !list.includes(name)) list.push(name);
      }
    }
  }

  const favorByHero = new Map<string, any>();
  for (const row of tables.favor || []) {
    const heroId = String(row.hero_id || '').trim();
    if (heroId && !favorByHero.has(heroId)) favorByHero.set(heroId, row);
  }

  const skinsByOwner = new Map<string, Array<{ groupId: string, skinName: string, cgNames: string[] }>>();
  for (const row of tables.skin_setting || []) {
    const groupId = String(row.group_id || '').trim();
    const skinName = String(row.skin_name || '').trim() || groupId;
    const useIds = String(row.use_hero_id || '').split('/').map((s: string) => s.trim()).filter(Boolean);
    const names: string[] = [];
    const addName = (candidate: string) => {
      const canonical = bgNameByLower.get(candidate.toLowerCase());
      if (canonical && !names.includes(canonical)) names.push(canonical);
    };
    for (const n of skinCg.get(groupId) || []) addName(n);
    for (const field of ['h_cg1', 'h_cg2', 'h_cg3']) {
      const raw = String(row[field] || '').trim();
      if (!raw) continue;
      if (bgNameByLower.has(raw.toLowerCase())) addName(raw);
      else for (const candidate of allDialogBg) if (candidate.startsWith(`${raw}_`)) addName(candidate);
    }
    for (const useId of useIds) {
      if (!skinsByOwner.has(useId)) skinsByOwner.set(useId, []);
      skinsByOwner.get(useId)!.push({ groupId, skinName, cgNames: names });
    }
  }

  const roles: any[] = [];
  for (const row of tables.herobook || []) {
    const id = String(row.id || '').trim();
    const name = String(row.name || '').trim();
    if (!id || !name) continue;
    const cv = String(row.cv || '').trim();
    const illustrator = String(row.illustrator || '').trim();
    const labelMap = new Map<string, string>();
    const addCg = (rawName: string, label = 'CG') => {
      const asset = bgAssetFor(rawName);
      if (!asset) return;
      if (!labelMap.has(asset.name) || label !== 'CG') labelMap.set(asset.name, labelMap.get(asset.name) || label);
    };
    for (const n of roleCg.get(id) || []) addCg(n, '角色 CG');
    const favor = favorByHero.get(id);
    if (favor) {
      for (const field of ['memo_cg1', 'memo_cg2', 'memo_cg3']) {
        for (const part of String(favor[field] || '').split('/')) {
          const clean = part.trim();
          if (clean.startsWith('cg_')) addCg(clean, '角色回忆 CG');
        }
      }
    }
    for (const skin of skinsByOwner.get(id) || []) {
      for (const name of skin.cgNames) addCg(name, `皮肤 · ${skin.skinName}`);
    }
    const chainSummaries = Array.isArray(summary.roles?.[id]) ? summary.roles[id] : [];
    for (const chain of chainSummaries) {
      for (const name of chain.cgNames || []) addCg(name, '角色回忆 CG');
      for (const bg of chain.bgIds || []) {
        if (String(bg).toLowerCase().startsWith('cg_')) addCg(String(bg), '剧情 CG');
      }
    }
    const cg = [...labelMap.entries()].map(([name, label]) => {
      const asset = bgAssetFor(name)!;
      return { name: asset.name, key: asset.key, label };
    }).sort((a, b) => a.name.localeCompare(b.name));

    roles.push({
      id,
      name,
      kind: 'character',
      nameAliases: [...new Set([name, id, cv].filter(Boolean))],
      artists: illustrator ? [illustrator] : [],
      cv,
      introl: '',
      portraitKey: bundleUrlFor(versions, `PatchRes/MERC/PIC/${id}`) ? `PatchRes/MERC/PIC/${id}` : null,
      cg,
      stories: chainSummaries.map(publicStorySummary)
    });
  }
  roles.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

  const mainStories = (Array.isArray(summary.review) ? summary.review : []).map(publicStorySummary);
  roles.push({
    id: 'main',
    name: '主线与活动剧情',
    kind: 'story',
    nameAliases: ['主线', '活动剧情', 'review', 'main'],
    artists: [],
    cv: '',
    introl: '',
    portraitKey: null,
    cg: [],
    stories: mainStories
  });

  return {
    version: `webgl-${settingVer}`,
    settingVer: String(settingVer),
    baseUrl: 'https://eg-patch.funyoursjapan.pink/res_2021',
    generated: new Date().toISOString(),
    characters: roles
  };
}

export async function syncCatalog(root: string, { fetchResource, onProgress = () => {} }: any = {}) {
  onProgress({ phase: 'version', message: '正在读取资源版本清单' });
  const fetchImpl = wrapFetchWithUa(fetchResource);
  const versions = await fetchAssetVersions(fetchImpl);
  writeAssetVersions(root, versions);
  const settingVer = String(versions['setting/tw']);

  const settingDir = path.join(root, 'cache/setting');
  const settingFile = path.join(settingDir, 'setting-tw.unityfs');
  const stateFile = path.join(settingDir, 'state.json');
  const state = readJson(stateFile, {});
  const tablesDir = path.join(root, 'cache/tables');
  const tablesJsonFile = path.join(tablesDir, 'tables.json');
  const summaryFile = path.join(tablesDir, 'chains-summary.json');
  const existingCatalog = readCatalog(root);

  const cacheReady = isUnityFs(settingFile)
    && state.settingVer === settingVer
    && fs.existsSync(tablesJsonFile)
    && fs.existsSync(summaryFile);

  if (!cacheReady || existingCatalog.settingVer !== settingVer || !existingCatalog.characters?.length) {
    if (!cacheReady) {
      onProgress({ phase: 'catalog', message: '正在下载并解密主数据包（约 56MB）' });
      const url = bundleUrlFor(versions, 'setting/TW');
      if (!url) throw new Error('版本清单中未找到 setting/TW 下载地址。');
      const result = await downloadUrls(root, [{ url }], {
        fetchResource: fetchImpl,
        maxBytes: 200 * 1024 * 1024,
        concurrency: 1,
        timeoutMs: 600000,
        validate: async (body: Buffer) => { decryptSetting(body); }
      });
      if (result.failed) throw new Error(`主数据包下载失败：${result.errors?.[0]?.error || '网络错误'}`);
      const rawFile = packBodyPath(root, url);
      if (!rawFile) throw new Error('主数据包缓存缺失。');
      const decrypted = decryptSetting(fs.readFileSync(rawFile));
      fs.mkdirSync(settingDir, { recursive: true });
      writeAtomicFileSync(settingFile, decrypted);
    }

    onProgress({ phase: 'catalog', message: '正在解析剧情链与角色表' });
    await runPython('unity_export.py', { command: 'tables', source: settingFile, cacheDir: tablesDir }, { timeoutMs: 15 * 60 * 1000 });
    writeJson(stateFile, { settingVer });
  }

  const tablesData = readJson(tablesJsonFile, null);
  const summary = readJson(summaryFile, { roles: {}, review: [] });
  if (!tablesData) throw new Error('主数据表缓存读取失败。');
  const catalog = buildCatalogFromTables(versions, tablesData, summary, settingVer);
  writeCatalog(root, catalog);
  onProgress({ phase: 'done', message: `目录已更新（${catalog.characters.length} 个角色/入口）`, stats: { characters: catalog.characters.length } });
  return catalog;
}

export async function ensureAssetMap(root: string, fetchResource?: any) {
  const cached = readAssetVersions(root);
  if (Object.keys(cached).length) return cached;
  const versions = await fetchAssetVersions(wrapFetchWithUa(fetchResource));
  writeAssetVersions(root, versions);
  return versions;
}
