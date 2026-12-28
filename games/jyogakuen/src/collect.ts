import fs from 'node:fs';
import path from 'node:path';
import { buildCatalog, SPRITE_NAMES, SPRITE_VARIANTS } from './catalog.ts';
import { collectStoryAssets } from './script-utils.ts';
import { apiPost, downloadFile, downloadScript, fileExists, mapLimit, readJson, storyFileId, writeJson } from './source.ts';

export function catalogPath(root: string): string {
  return path.join(root, 'metadata/catalog.json');
}

export function readCatalog(root: string): any {
  return readJson(catalogPath(root), { version: 1, characters: [], stories: [] });
}

export function saveCatalog(root: string, catalog: any) {
  writeJson(catalogPath(root), catalog);
}

export function localLibraryFile(root: string, relative: string): string {
  const normalized = relative.replace(/^\/+/, '');
  const full = path.resolve(root, 'library', normalized);
  const base = path.resolve(root, 'library');
  if (!full.startsWith(base + path.sep)) throw new Error(`非法相对路径：${relative}`);
  return full;
}

export function scriptLocalFile(root: string, scriptId: string): string {
  return localLibraryFile(root, `stories/${storyFileId(scriptId)}.json`);
}

function compactDetail(cardData: any) {
  return {
    name: String(cardData?.name || ''),
    rarity: { rarity_name: String(cardData?.rarity?.rarity_name || '') },
    voice: cardData?.voice || null
  };
}

export async function fetchAllCards(fetchResource: any, session: { userId: string; token: string }, onProgress: (patch: any) => void = () => {}) {
  const uid = encodeURIComponent(String(session.userId));
  const first = await apiPost(fetchResource, session, `album/card/${uid}/`, { page: 1, get_flag: '', attribute: '', selector: '' });
  const cards: any[] = Array.isArray(first?.card_data) ? [...first.card_data] : [];
  const maxPage = Math.max(1, Number(first?.max_page_no) || 1);
  const pages = Array.from({ length: Math.max(0, maxPage - 1) }, (_, i) => i + 2);
  await mapLimit(pages, 4, async page => {
    const res = await apiPost(fetchResource, session, `album/card/${uid}/`, { page, get_flag: '', attribute: '', selector: '' });
    if (Array.isArray(res?.card_data)) cards.push(...res.card_data);
    if (page % 10 === 0) onProgress({ phase: 'catalog', message: `正在读取卡牌列表（${page}/${maxPage} 页）…`, checked: page, targets: maxPage });
  });
  const seen = new Set<string>();
  return cards.filter(card => {
    const id = String(card?.card_id ?? '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export async function fetchAllLewd(fetchResource: any, session: { userId: string; token: string }, onProgress: (patch: any) => void = () => {}) {
  const uid = encodeURIComponent(String(session.userId));
  const selectors = ['stage', 'event', 'card_evolution'];
  const all: any[] = [];
  const seen = new Set<string>();
  for (const selector of selectors) {
    const first = await apiPost(fetchResource, session, `album/lewd/${uid}/`, { page: 1, selector });
    const list = Array.isArray(first?.lewd_data) ? first.lewd_data : [];
    const maxPage = Math.max(1, Number(first?.max_page_no) || 1);
    const pages = Array.from({ length: Math.max(0, maxPage - 1) }, (_, i) => i + 2);
    const pageLists = await mapLimit(pages, 4, async page => {
      const res = await apiPost(fetchResource, session, `album/lewd/${uid}/`, { page, selector });
      if (page % 20 === 0) onProgress({ phase: 'catalog', message: `正在读取图鉴回想（${selector} ${page}/${maxPage} 页）…` });
      return Array.isArray(res?.lewd_data) ? res.lewd_data : [];
    });
    for (const entry of [...list, ...pageLists.flat()]) {
      const key = String(entry?.story_file || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      all.push(entry);
    }
  }
  return all;
}

export function knownCardDetails(catalog: any): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const chara of catalog?.characters || []) {
    for (const card of chara.cards || []) {
      if (card?.cardId) map[String(card.cardId)] = { name: card.name || '', rarity: { rarity_name: card.rarity || '' }, voice: card.hasVoice ? 'voice' : null };
    }
  }
  return map;
}

export async function fetchCardDetails(
  fetchResource: any,
  session: { userId: string; token: string },
  cards: any[],
  known: Record<string, unknown> = {},
  onProgress: (patch: any) => void = () => {}
): Promise<{ details: Record<string, unknown>; warnings: string[] }> {
  const uid = encodeURIComponent(String(session.userId));
  const details: Record<string, unknown> = { ...known };
  const warnings: string[] = [];
  const missing = cards.filter(card => card?.card_id != null && !details[String(card.card_id)]);
  let done = 0;
  onProgress({ phase: 'catalog', message: `正在读取卡牌详情（0/${missing.length}）…`, checked: 0, targets: missing.length });
  await mapLimit(missing, 8, async card => {
    const cardId = String(card.card_id);
    try {
      const res = await apiPost(fetchResource, session, `album/card_detail/${uid}/`, { card_id: cardId, evolution: 1 });
      const cardData = res?.card_data;
      if (cardData) details[cardId] = compactDetail(cardData);
    } catch (error: any) {
      if (error?.sessionInvalid) throw error;
      if (warnings.length < 20) warnings.push(`卡牌 ${cardId} 详情读取失败：${error?.message || error}`);
    } finally {
      done++;
      if (done % 50 === 0 || done === missing.length) onProgress({ phase: 'catalog', message: `正在读取卡牌详情（${done}/${missing.length}）…`, checked: done, targets: missing.length });
    }
  });
  return { details, warnings };
}

export function candidateScriptIds(lewd: any[]): string[] {
  const set = new Set<string>();
  for (const entry of lewd || []) {
    const file = String(entry?.story_file || '');
    if (!file) continue;
    const id = file.replace(/^https?:\/\/[^/]+\//i, '').replace(/^(?:master\/)?story\/p\//, '').replace(/\.json$/i, '');
    if (id) set.add(id);
  }
  for (let n = 1; n <= 160; n++) {
    set.add(`quest/quest_pro_${n}`);
    set.add(`quest/quest_clear_${n}`);
  }
  for (let n = 1; n <= 220; n++) set.add(`event/raid/quest_first_${n}`);
  for (let n = 0; n <= 12; n++) set.add(`tutorial/tyu${String(n).padStart(2, '0')}`);
  for (const area of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, ...Array.from({ length: 60 }, (_, i) => 101 + i)]) {
    for (let stage = 1; stage <= 24; stage++) set.add(`quest/quest_area_${area}_${stage}`);
  }
  const hids = new Set<string>();
  for (const id of Object.keys(SPRITE_NAMES)) {
    hids.add(id);
    for (const v of SPRITE_VARIANTS[id] || []) hids.add(v);
  }
  for (const hid of hids) {
    if (!/^1\d{3}$/.test(hid)) continue;
    for (let step = 1; step <= 7; step++) {
      set.add(`nampa/nampa_${hid}_${step}`);
      set.add(`nampa/nampa_select_${hid}_${step}`);
      for (let sub = 1; sub <= 6; sub++) set.add(`nampa/nampa_${hid}_${step}_${sub}`);
    }
  }
  return [...set];
}

/** 探测并下载缺失的剧本 JSON 到本地 library/stories（已存在则直接视为命中）。 */
export async function syncScripts(options: {
  root: string;
  fetchResource: any;
  candidates: string[];
  knownScriptIds?: Set<string>;
  concurrency?: number;
  onProgress?: (patch: any) => void;
}): Promise<{ found: string[]; downloaded: number; failed: number }> {
  const { root, fetchResource, candidates } = options;
  const known = options.knownScriptIds || new Set<string>();
  const onProgress = options.onProgress || (() => {});
  const found: string[] = [];
  let downloaded = 0, failed = 0, done = 0;
  const targets = candidates.length;
  onProgress({ phase: 'stories', message: `正在检查剧本文件（0/${targets}）…`, checked: 0, targets });
  await mapLimit(candidates, options.concurrency || 16, async scriptId => {
    const dest = scriptLocalFile(root, scriptId);
    if (known.has(scriptId) && fileExists(dest)) { found.push(scriptId); done++; return; }
    if (fileExists(dest)) {
      try { JSON.parse(fs.readFileSync(dest, 'utf8')); found.push(scriptId); done++; return; } catch { /* 损坏则重新下载 */ }
    }
    const r = await downloadScript(fetchResource, scriptId, dest, { retries: 2 });
    if (r === 'saved' || r === 'skipped') { found.push(scriptId); if (r === 'saved') downloaded++; }
    else if (r === 'failed') {
      // 仅对已知角色 nampa/album 关键路径记录失败；其余 404 属于探测候选正常缺失
      if (known.has(scriptId)) failed++;
    }
    done++;
    if (done % 200 === 0 || done === targets) onProgress({ phase: 'stories', message: `正在检查剧本文件（${done}/${targets}）…`, checked: done, targets });
  });
  found.sort();
  return { found, downloaded, failed };
}

/** 通过已登录会话参数拉取最新目录（卡牌、H 回想、缺失卡牌详情、全部剧本路径）。 */
export async function fetchFullCatalog(
  fetchResource: any,
  session: { userId: string; token: string },
  options: { root: string; knownCatalog?: any; onProgress?: (patch: any) => void } = { root: '' }
): Promise<{ characters: any[]; stories: any[]; warnings: string[]; catalog: any }> {
  const { root } = options;
  const onProgress = options.onProgress || (() => {});
  const warnings: string[] = [];
  const knownCatalog = options.knownCatalog || readCatalog(root);
  const knownDetails = knownCardDetails(knownCatalog);

  onProgress({ phase: 'catalog', message: '正在读取卡牌列表…' });
  const cards = await fetchAllCards(fetchResource, session, onProgress);
  onProgress({ phase: 'catalog', message: '正在读取图鉴回想列表…' });
  const lewd = await fetchAllLewd(fetchResource, session, onProgress);
  const detailResult = await fetchCardDetails(fetchResource, session, cards, knownDetails, onProgress);
  warnings.push(...detailResult.warnings);

  const knownScriptIds = new Set<string>();
  for (const story of knownCatalog.stories || []) {
    for (const id of story.scripts || [story.scriptId]) if (id) knownScriptIds.add(String(id));
  }
  const candidates = candidateScriptIds(lewd);
  onProgress({ phase: 'stories', message: '正在同步剧本 JSON…' });
  const synced = await syncScripts({ root, fetchResource, candidates, knownScriptIds, concurrency: 16, onProgress });
  if (synced.failed > 0) warnings.push(`${synced.failed} 个已知剧本同步失败。`);

  const selectScripts: Record<string, unknown> = {};
  for (const scriptId of synced.found) {
    if (!/^nampa\/nampa_select_/.test(scriptId)) continue;
    const parsed = readJson(scriptLocalFile(root, scriptId), null);
    if (Array.isArray(parsed)) selectScripts[scriptId] = parsed;
  }

  const built = buildCatalog({ cards, cardDetails: detailResult.details, lewd, scriptPaths: synced.found, selectScripts });
  const catalog = { version: 1, game: 'jyogakuen', updatedAt: new Date().toISOString(), characters: built.characters, stories: built.stories };
  return { characters: catalog.characters, stories: catalog.stories, warnings, catalog };
}

export interface CollectOptions {
  root: string;
  catalog: any;
  fetchResource: any;
  charaIds?: string[];
  ids?: string;
  scope: string;
  onProgress?: (patch: any) => void;
}

/** 读取一篇故事的所有剧本文件（缺失时按需下载）。 */
export async function loadStoryScripts(root: string, story: any, fetchResource: any, download = false): Promise<Record<string, unknown>> {
  const map: Record<string, unknown> = {};
  for (const scriptId of story.scripts || [story.scriptId]) {
    const dest = scriptLocalFile(root, scriptId);
    if (download && !fileExists(dest)) await downloadScript(fetchResource, scriptId, dest, { retries: 2 });
    if (fileExists(dest)) {
      const parsed = readJson(dest, null);
      if (parsed) map[scriptId] = parsed;
    }
  }
  return map;
}

async function downloadAssets(
  fetchResource: any,
  root: string,
  assets: { images: string[]; sounds: string[]; voices: string[]; movies?: string[] },
  scopeMode: 'all' | 'images' | 'sounds' | 'voices' | 'cg' | 'movies',
  stats: { downloaded: number; skipped: number; failed: number; errors: { id: string; error: string }[] },
  storyId: string
) {
  const tally = (r: string, sub: string) => {
    if (r === 'saved') stats.downloaded++;
    else if (r === 'skipped') stats.skipped++;
    else { stats.failed++; if (stats.errors.length < 60) stats.errors.push({ id: storyId, error: `资源下载失败：${sub}` }); }
  };
  const jobs: { sub: string; optional?: boolean }[] = [];
  if (scopeMode === 'all' || scopeMode === 'images') {
    for (const sub of assets.images) jobs.push({ sub });
  }
  if (scopeMode === 'all' || scopeMode === 'sounds') {
    for (const sub of assets.sounds) jobs.push({ sub });
  }
  if (scopeMode === 'all' || scopeMode === 'voices') {
    for (const sub of assets.voices) jobs.push({ sub });
  }
  if (scopeMode === 'movies') {
    for (const movie of assets.movies || []) jobs.push({ sub: `movie/${movie}` });
  }
  await mapLimit(jobs, 8, async job => {
    const dest = localLibraryFile(root, `res/${job.sub}`);
    const r = await downloadFile(fetchResource, job.sub, dest, {});
    if (job.optional && r === 'failed') { stats.skipped++; return; }
    tally(r, job.sub);
  });
}

export async function collectResources(options: CollectOptions) {
  const { root, catalog, fetchResource, scope } = options;
  const onProgress = options.onProgress || (() => {});
  const charaIds = options.charaIds?.length ? new Set(options.charaIds) : null;
  const explicitTokens = new Set(String(options.ids || '').split(/[\s,，;]+/).map(s => s.trim()).filter(Boolean));

  const selectedCharas = (catalog.characters || []).filter((c: any) => {
    if (charaIds) return charaIds.has(c.id);
    if (explicitTokens.size) return explicitTokens.has(c.id) || explicitTokens.has(c.key);
    return true;
  });
  const charaKeySet = new Set(selectedCharas.map((c: any) => c.id));

  const selectedStories: any[] = (catalog.stories || []).filter((s: any) => {
    if (explicitTokens.has(s.id) || explicitTokens.has(s.scriptId)) return true;
    if (explicitTokens.size > 0 && options.ids && (explicitTokens.has(s.character) || s.characters?.some((id: string) => explicitTokens.has(id)))) return true;
    if (options.ids && explicitTokens.size > 0 && !charaIds) return false;
    if (!charaIds) return true;
    return (s.character && charaKeySet.has(s.character)) || (s.characters || []).some((id: string) => charaKeySet.has(id));
  });

  const includePortraits = scope === 'all' || scope === 'portraits';
  const includeCg = scope === 'all' || scope === 'cg';
  const includeMotions = scope === 'all' || scope === 'motions';
  const includeVoices = scope === 'all' || scope === 'voices';
  const includeStories = scope === 'all' || scope === 'stories';
  const wantScripts = includeStories || includeVoices || includeCg || includeMotions;

  const stats = { downloaded: 0, skipped: 0, failed: 0, storiesOk: 0, errors: [] as { id: string; error: string }[] };
  const tally = (r: string): string => { if (r === 'saved') stats.downloaded++; else if (r === 'skipped') stats.skipped++; else stats.failed++; return r; };

  if (includePortraits) {
    onProgress({ phase: 'portraits', message: '正在下载角色立绘…' });
    for (const chara of selectedCharas) {
      if (chara.kind !== 'chara') continue;
      for (const sprite of chara.sprites || [chara.id]) {
        const sub = `chara/${sprite}.png`;
        tally(await downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}));
      }
      // 头像（仅部分角色存在，可选）
      const avatar = await downloadFile(fetchResource, `avatar/${chara.id}.jpg`, localLibraryFile(root, `res/avatar/${chara.id}.jpg`), {});
      if (avatar === 'failed') { try { fs.unlinkSync(localLibraryFile(root, `res/avatar/${chara.id}.jpg`)); } catch { /* ignore */ } }
      onProgress({ phase: 'portraits', message: `立绘：${chara.name}` });
    }
  }

  if (includeCg) {
    onProgress({ phase: 'cg', message: '正在下载卡牌与 CG…' });
    for (const chara of selectedCharas) {
      for (const card of chara.cards || []) {
        const sub = `card/${card.cardId}.jpg`;
        tally(await downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}));
      }
      onProgress({ phase: 'cg', message: `卡牌：${chara.name}` });
    }
    for (const story of selectedStories) {
      if (!story.lewdImage) continue;
      tally(await downloadFile(fetchResource, story.lewdImage, localLibraryFile(root, `res/${story.lewdImage}`), {}));
    }
  }

  if (includeVoices) {
    onProgress({ phase: 'voices', message: '正在下载卡牌语音…' });
    for (const chara of selectedCharas) {
      for (const card of chara.cards || []) {
        if (!card.hasVoice) continue;
        const sub = `voice/card/1_${card.cardId}.mp3`;
        tally(await downloadFile(fetchResource, sub, localLibraryFile(root, `res/${sub}`), {}));
      }
      onProgress({ phase: 'voices', message: `卡牌语音：${chara.name}` });
    }
  }

  if (wantScripts && (includeStories || includeVoices || includeMotions)) {
    const queue = selectedStories;
    let done = 0;
    onProgress({ phase: 'stories', targets: queue.length, checked: 0, message: `正在处理 ${queue.length} 篇剧情…` });
    await mapLimit(queue, 4, async story => {
      const scripts = await loadStoryScripts(root, story, fetchResource, true);
      const mainScript = scripts[story.scriptId];
      if (!mainScript) {
        stats.failed++;
        stats.errors.push({ id: story.id, error: `剧本下载失败：${story.scriptId}` });
        done++; onProgress({ checked: done, failed: stats.failed });
        return;
      }
      stats.storiesOk++;
      const assets = collectStoryAssets(story, scripts);
      if (includeStories) {
        // 电影帧元数据（供离线播放序列帧计算帧数与帧率）
        await downloadFile(fetchResource, 'movie/movie.json', localLibraryFile(root, 'res/movie/movie.json'), { expectJson: true });
        await downloadAssets(fetchResource, root, assets, 'all', stats, story.id);
      } else if (includeMotions) {
        await downloadFile(fetchResource, 'movie/movie.json', localLibraryFile(root, 'res/movie/movie.json'), { expectJson: true });
        await downloadAssets(fetchResource, root, assets, 'movies', stats, story.id);
      } else if (includeVoices) {
        await downloadAssets(fetchResource, root, assets, 'voices', stats, story.id);
      }
      done++;
      if (done % 2 === 0 || done === queue.length) onProgress({ checked: done, failed: stats.failed, saved: stats.storiesOk });
    });
  }

  return { ...stats, failed: stats.failed };
}
