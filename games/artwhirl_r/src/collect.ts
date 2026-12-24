import fs from 'node:fs';
import path from 'node:path';
import { collectScriptAssets } from './script-utils.ts';
import { buildCatalog, groupKeysForCategory } from './catalog.ts';
import { apiPost, downloadFile, fileExists, mapLimit, readJson, writeJson } from './source.ts';

export function catalogPath(root: string): string {
  return path.join(root, 'metadata/catalog.json');
}

export function readCatalog(root: string): any {
  return readJson(catalogPath(root), { version: 1, characters: [], stories: [] });
}

export function saveCatalog(root: string, catalog: any) {
  writeJson(catalogPath(root), catalog);
}

function galleryList(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.detail)) return value.detail;
  return [];
}

/** 通过已登录会话参数拉取最新目录（分类、分组、关卡剧本、H 场景、图鉴、服装集合）。 */
export async function fetchFullCatalog(
  fetchResource: any,
  session: { userId: string; token: string },
  onProgress: (patch: any) => void = () => {}
): Promise<{ characters: any[]; stories: any[]; warnings: string[] }> {
  const warnings: string[] = [];
  onProgress({ phase: 'catalog', message: '正在读取任务分类与角色集合…' });
  const [categoryRes, charaRes, hRes, galleryRes] = await Promise.all([
    apiPost(fetchResource, session, 'quest/getQuestCategory'),
    apiPost(fetchResource, session, 'chara/getCharaGroup'),
    apiPost(fetchResource, session, 'quest/getHsceneList'),
    apiPost(fetchResource, session, 'quest/getGalleryList')
  ]);

  const categories = (categoryRes?.quest?.category || []).filter((c: any) => c && c.res_id && c.pos_no);
  const groupsByCategory: Record<string, any[]> = {};
  for (const cat of categories) {
    try {
      const res = await apiPost(fetchResource, session, 'quest/getQuestGroup', { category: cat.res_id });
      groupsByCategory[cat.res_id] = Array.isArray(res?.quest?.group) ? res.quest.group : [];
    } catch (error: any) {
      if (error?.sessionInvalid) throw error;
      groupsByCategory[cat.res_id] = [];
      warnings.push(`读取分类 ${cat.res_id} 分组失败：${error?.message || error}`);
    }
  }

  // 主线未解锁章节不会出现在 getQuestGroup 中（只返回已解锁的序章），
  // 但 getQuestStage 可以直接读取后续连续 sys_id（1000=序章, 1001=第1章…）。这里顺序探测补齐全部主线。
  if (categories.some((c: any) => c.res_id === 'main')) {
    const mainGroupList = groupsByCategory.main || [];
    groupsByCategory.main = mainGroupList;
    let consecutiveMiss = 0;
    for (let sysId = 1000; sysId <= 1200 && consecutiveMiss < 2; sysId++) {
      if (mainGroupList.some((g: any) => Number(g.sys_id) === sysId)) { consecutiveMiss = 0; continue; }
      try {
        const st = await apiPost(fetchResource, session, 'quest/getQuestStage', { sys_id: sysId, category_id: 1 });
        const list = Array.isArray(st?.quest?.story) ? st.quest.story : [];
        if (!list.length) { consecutiveMiss++; continue; }
        const firstPrefix = String(list[0]?.res_id || '').split('/')[0];
        const chapterNum = Number(String(sysId - 999));
        mainGroupList.push({ sys_id: sysId, res_id: firstPrefix || `main${String(chapterNum).padStart(2, '0')}`, name: `第${chapterNum}章` });
        consecutiveMiss = 0;
      } catch (error: any) {
        if (error?.sessionInvalid) throw error;
        consecutiveMiss++;
      }
    }
  }

  const stages: { sys_id: number; res_id: string; category: string; categoryId: number }[] = [];
  const seenStageGroup = new Set<string>();
  for (const cat of categories) {
    for (const g of groupsByCategory[cat.res_id] || []) {
      const key = `${cat.pos_no}:${g.sys_id}`;
      if (seenStageGroup.has(key)) continue;
      seenStageGroup.add(key);
      stages.push({ sys_id: g.sys_id, res_id: g.res_id, category: cat.res_id, categoryId: Number(cat.pos_no), name: String(g.name || '') } as any);
    }
  }

  const storiesByGroupKey: Record<string, any[]> = {};
  let checked = 0;
  onProgress({ phase: 'catalog', message: '正在读取各分组剧本列表…', targets: stages.length, checked: 0 });
  await mapLimit(stages, 8, async stage => {
    try {
      const res = await apiPost(fetchResource, session, 'quest/getQuestStage', { sys_id: stage.sys_id, category_id: stage.categoryId });
      storiesByGroupKey[`${stage.category}:${stage.sys_id}`] = Array.isArray(res?.quest?.story) ? res.quest.story : [];
    } catch (error: any) {
      if (error?.sessionInvalid) throw error;
      storiesByGroupKey[`${stage.category}:${stage.sys_id}`] = [];
      if (warnings.length < 20) warnings.push(`分组 ${stage.res_id || stage.sys_id} 剧本列表读取失败：${error?.message || error}`);
    } finally {
      checked++;
      if (checked % 25 === 0 || checked === stages.length) onProgress({ phase: 'catalog', targets: stages.length, checked });
    }
  });

  const galleryRaw = galleryRes?.gallery || {};
  const gallery: Record<string, any[]> = {};
  for (const key of Object.keys(galleryRaw)) gallery[key] = galleryList(galleryRaw[key]);

  const built = buildCatalog({
    groupsByCategory,
    stages,
    storiesByGroupKey,
    hStoryList: Array.isArray(hRes?.quest?.h_story) ? hRes.quest.h_story : [],
    gallery,
    charaGroups: Array.isArray(charaRes?.chara?.group) ? charaRes.chara.group : []
  });

  // 去重服装集合跨分类引用
  const catalog = {
    version: 1,
    game: 'artwhirl_r',
    updatedAt: new Date().toISOString(),
    characters: built.characters,
    stories: built.stories,
    groupCategories: {
      main: groupKeysForCategory('main')
    }
  };
  return { characters: catalog.characters, stories: catalog.stories, warnings, catalog } as any;
}

export function localLibraryFile(root: string, relative: string): string {
  const normalized = relative.replace(/^\/+/, '');
  const full = path.resolve(root, 'library', normalized);
  const base = path.resolve(root, 'library');
  if (!full.startsWith(base + path.sep)) throw new Error(`非法相对路径：${relative}`);
  return full;
}

async function saveRawScript(root: string, story: any, fetchResource: any, force: boolean): Promise<{ ok: boolean; script?: any; error?: string }> {
  const dest = localLibraryFile(root, story.file);
  if (!force && fileExists(dest)) {
    const cached = readJson(dest, null);
    if (cached && Array.isArray(cached.dic)) return { ok: true, script: cached };
  }
  const result = await downloadFile(fetchResource, `script/${story.scriptId}.json`, `${dest}.tmp-fetch`, { force: true, expectJson: true, retries: 3 });
  const tmpFile = `${dest}.tmp-fetch`;
  if (result === 'failed') {
    try { fs.unlinkSync(tmpFile); } catch {}
    return { ok: false, error: `剧本下载失败：${story.scriptId}` };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
    // 压缩空白以减小磁盘与种子体积
    writeJson(dest, raw);
    fs.unlinkSync(tmpFile);
    return { ok: true, script: raw };
  } catch (error: any) {
    try { fs.unlinkSync(tmpFile); } catch {}
    return { ok: false, error: `剧本解析失败：${story.scriptId}（${error?.message || error}）` };
  }
}

async function downloadCharaSet(fetchResource: any, root: string, setKey: string, force: boolean) {
  let downloaded = 0, skipped = 0, failed = 0;
  const tally = (r: string) => { if (r === 'saved') downloaded++; else if (r === 'skipped') skipped++; else failed++; };
  const dir = `chara/${setKey}`;
  const layoutRes = await downloadFile(fetchResource, `${dir}/layout.json`, localLibraryFile(root, `res/${dir}/layout.json`), { force, expectJson: true });
  tally(layoutRes);
  if (layoutRes === 'failed') return { downloaded, skipped, failed };
  const layout = readJson(localLibraryFile(root, `res/${dir}/layout.json`), []);
  const items = Array.isArray(layout) ? layout : [];
  const tasks: Promise<string>[] = [];
  tasks.push(downloadFile(fetchResource, `${dir}/atlas.json`, localLibraryFile(root, `res/${dir}/atlas.json`), { force, expectJson: true }).then(r => (tally(r), r)));
  if (items.some((it: any) => it && it.atlas)) {
    tasks.push(downloadFile(fetchResource, `${dir}/atlas.png`, localLibraryFile(root, `res/${dir}/atlas.png`), { force }).then(r => (tally(r), r)));
  }
  for (const item of items) {
    if (!item || typeof item.key !== 'string' || !item.key.includes('_body') || item.type !== 'group') continue;
    const filePart = item.key.slice(item.key.indexOf('_') + 1);
    const sub = `${dir}/${filePart}.png`;
    tasks.push(downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), { force }).then(r => (tally(r), r)));
  }
  await Promise.all(tasks);
  return { downloaded, skipped, failed };
}

async function downloadCharacterExtras(fetchResource: any, root: string, chara: any, includePortraits: boolean) {
  const stats = { downloaded: 0, skipped: 0, failed: 0 };
  const tally = (r: string) => { if (r === 'saved') stats.downloaded++; else if (r === 'skipped') stats.skipped++; else stats.failed++; };
  if (includePortraits) {
    for (const outfit of chara.outfits || []) {
      const r = await downloadCharaSet(fetchResource, root, outfit.resId, false);
      stats.downloaded += r.downloaded; stats.skipped += r.skipped; stats.failed += r.failed;
    }
    // 战斗立绘（cutin.png 与服装差分 cutin<N>.png）
    tally(await downloadFile(fetchResource, `chara/${chara.id}/cutin.png`, localLibraryFile(root, `res/chara/${chara.id}/cutin.png`), {}));
    for (const outfit of (chara.outfits || []).filter((o: any) => Number(o.costume) > 0)) {
      const n = Number(outfit.costume);
      tally(await downloadFile(fetchResource, `chara/${chara.id}/cutin${n}.png`, localLibraryFile(root, `res/chara/${chara.id}/cutin${n}.png`), {}));
    }
  }
  return stats;
}

export interface CollectOptions {
  root: string;
  catalog: any;
  fetchResource: any;
  charaIds?: string[];
  ids?: string;           // 自定义编号/范围（逗号分隔 story id 或 scriptId）
  scope: string;          // all | portraits | cg | stories
  onProgress?: (patch: any) => void;
}

export async function collectResources(options: CollectOptions) {
  const { root, catalog, fetchResource, scope } = options;
  const onProgress = options.onProgress || (() => {});
  const charaIds = options.charaIds?.length ? new Set(options.charaIds) : null;
  const explicitTokens = new Set(String(options.ids || '').split(/[\s,，;]+/).map(s => s.trim()).filter(Boolean));

  const selectedCharas = (catalog.characters || []).filter((c: any) => !charaIds || charaIds.has(c.id));
  // 若 ids 精确匹配角色 ID 也支持（拉取页手填角色 key）
  const effectiveCharas = charaIds && selectedCharas.length === 0
    ? (catalog.characters || []).filter((c: any) => explicitTokens.has(c.id) || explicitTokens.has(c.key))
    : selectedCharas;
  const charaKeySet = new Set(effectiveCharas.map((c: any) => c.id));

  const selectedStories: any[] = (catalog.stories || []).filter((s: any) => {
    if (explicitTokens.has(s.id) || explicitTokens.has(s.scriptId)) return true;
    if (explicitTokens.size > 0 && options.ids && (explicitTokens.has(s.character) || s.characters?.some((id: string) => explicitTokens.has(id)))) return true;
    if (options.ids && explicitTokens.size > 0 && !charaIds) return false;
    if (!charaIds) return true;
    return s.character && charaKeySet.has(s.character) || (s.characters || []).some((id: string) => charaKeySet.has(id));
  });

  const includePortraits = scope === 'all' || scope === 'portraits';
  const includeStoryMedia = scope === 'all' || scope === 'stories';
  const includeCgOnly = scope === 'cg';
  const wantStories = scope === 'all' || scope === 'stories' || scope === 'cg';

  const stats = { downloaded: 0, skipped: 0, failed: 0, storiesOk: 0, errors: [] as { id: string; error: string }[] };
  const tally = (r: string): string => { if (r === 'saved') stats.downloaded++; else if (r === 'skipped') stats.skipped++; else stats.failed++; return r; };

  if (includePortraits) {
    onProgress({ phase: 'portraits', message: '正在下载角色立绘集合…' });
    for (const chara of effectiveCharas) {
      if (chara.kind !== 'chara') continue;
      const r = await downloadCharacterExtras(fetchResource, root, chara, true);
      stats.downloaded += r.downloaded; stats.skipped += r.skipped; stats.failed += r.failed;
      onProgress({ phase: 'portraits', message: `立绘：${chara.name}` });
    }
  }

  if (wantStories) {
    const queue: { story: any; imagesOnly: boolean }[] = selectedStories.map(story => ({ story, imagesOnly: includeCgOnly && !includeStoryMedia }));
    let done = 0;
    onProgress({ phase: 'stories', targets: queue.length, checked: 0, message: `正在处理 ${queue.length} 篇剧情…` });
    await mapLimit(queue, 5, async ({ story, imagesOnly }) => {
      const r = await saveRawScript(root, story, fetchResource, false);
      if (!r.ok || !r.script) {
        stats.failed++;
        stats.errors.push({ id: story.id, error: r.error || '未知错误' });
        if (stats.errors.length <= 30) onProgress({ message: r.error });
        done++; onProgress({ checked: done, failed: stats.failed });
        return;
      }
      stats.storiesOk++;
      const script = r.script;
      const assets = collectScriptAssets(script);
      const tasks: Promise<string>[] = [];
      if (imagesOnly) {
        // CG 范围：下载剧情内背景/CG（含 H 场景静态帧 0.jpg）
        const cgSubs = new Set<string>();
        for (const img of assets.images) {
          if (img.startsWith('chara/') && /\/0\.jpg$/.test(img)) cgSubs.add(img);
          if (img.startsWith('bg/')) cgSubs.add(img);
        }
        // 额外补 H 场景 0.jpg
        for (const idx of Array.isArray(script.bgs) ? script.bgs : []) {
          const val = script.dic?.[idx];
          if (typeof val === 'string' && /^chara\/.+@[0-9]+\.jpg$/.test(val)) cgSubs.add(val.replace(/[^/]+@[0-9]+\.jpg$/, '0.jpg'));
        }
        for (const sub of cgSubs) tasks.push(downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}).then(tally));
      } else {
        for (const sub of assets.images) tasks.push(downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}).then(tally));
        for (const sub of assets.sounds) tasks.push(downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}).then(tally));
        for (const sub of assets.voices) tasks.push(downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}).then(tally));
        for (const dir of assets.charaAtlases) {
          // 剧本立绘集合只下必要部件（已由 images 覆盖 body png）
          tasks.push((async () => {
            tally(await downloadFile(fetchResource, `${dir}/layout.json`, localLibraryFile(root, `res/${dir}/layout.json`), { expectJson: true }));
            tally(await downloadFile(fetchResource, `${dir}/atlas.json`, localLibraryFile(root, `res/${dir}/atlas.json`), { expectJson: true }));
            tally(await downloadFile(fetchResource, `${dir}/atlas.png`, localLibraryFile(root, `res/${dir}/atlas.png`), {}));
            return 'skipped';
          })());
        }
      }
      await Promise.all(tasks);
      done++;
      if (done % 2 === 0 || done === queue.length) onProgress({ checked: done, failed: stats.failed, saved: stats.storiesOk });
    });
  }

  return { ...stats, failed: stats.failed };
}
