/** Full catalog discovery for Kamihime Project R using an authenticated session token. */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { apiGet, cdnGet, mapLimit, readJson, writeJson, ensureDir, ksFirstUrl, type Session } from './source.ts';
import { compileKs, dir6FromResource, type CompiledKs } from './ks.ts';
import {
  categoryLabelFor, storyFileRel, storyIdFor,
  type CatalogCharacter, type CatalogData, type CatalogStory, type CategoryKind
} from './catalog.ts';

interface EpisodeItem { scenarioId: string; kind: 'scenario' | 'harem'; R: string }
interface EpisodeTask {
  epId: string;
  owner: string;          // 'c1' / 'u1' / 'main'
  anchorTitle: string;
  isR18: boolean;
  isGapExtra?: boolean;
  isMain?: boolean;
}

function epCacheDir(root: string): string {
  const d = path.join(root, 'metadata/discovery-cache');
  ensureDir(d);
  return d;
}

function safeName(text: string): string {
  return text.replace(/[^A-Za-z0-9_.-]/g, '_');
}

function flattenDataList(dataField: unknown): any[] {
  if (Array.isArray(dataField)) return dataField.filter(Boolean);
  if (dataField && typeof dataField === 'object') return Object.values(dataField).filter(Boolean);
  return [];
}

async function fetchAllPages(fetchResource: any, session: Session, basePath: string, perPage: number): Promise<any[]> {
  const sep = basePath.includes('?') ? '&' : '?';
  const first = await apiGet(fetchResource, session, `${basePath}${sep}page=1&per_page=${perPage}`);
  if (first.status !== 200 || !first.data) throw new Error(`读取列表 ${basePath} 失败（HTTP ${first.status}），请检查会话参数是否有效。`);
  const total = Number(first.data.max_record_count || 0);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const all: any[] = [...flattenDataList(first.data.data)];
  const rest: number[] = [];
  for (let p = 2; p <= pages; p++) rest.push(p);
  await mapLimit(rest, 6, async p => {
    const r = await apiGet(fetchResource, session, `${basePath}${sep}page=${p}&per_page=${perPage}`);
    if (r.status === 200 && r.data) all.push(...flattenDataList(r.data.data));
  });
  return all;
}

function flattenEpisode(body: any): EpisodeItem[] {
  const out: EpisodeItem[] = [];
  const push = (arr: any[], kind: 'scenario' | 'harem') => {
    for (const item of arr || []) {
      const scenarioId = String(kind === 'scenario' ? item?.scenario_id : item?.harem_scene_id || '');
      const R = String(item?.resource_directory || '');
      if (scenarioId && R) out.push({ scenarioId, kind, R });
    }
  };
  if (Array.isArray(body?.chapters)) {
    for (const ch of body.chapters) {
      push(ch?.scenarios, 'scenario');
      push(ch?.harem_scenes, 'harem');
    }
  }
  push(body?.scenarios, 'scenario');
  push(body?.harem_scenes, 'harem');
  return out;
}

export async function fetchFullCatalog(
  fetchResource: any,
  session: Session,
  root: string,
  onProgress: (patch: any) => void = () => {},
  opts: { writeStories?: boolean } = {}
): Promise<CatalogData & { warnings: string[] }> {
  const writeStories = opts.writeStories !== false;
  if (writeStories) ensureDir(path.join(root, 'library/stories'));
  const warnings: string[] = [];
  const cdir = epCacheDir(root);

  onProgress({ phase: 'catalog', message: '正在拉取角色与幻兽剧集目录…' });
  const [charEpRaw, sumEpRaw, libCharsRaw, libSumsRaw] = await Promise.all([
    fetchAllPages(fetchResource, session, '/gacha/harem_episodes/characters', 100),
    fetchAllPages(fetchResource, session, '/gacha/harem_episodes/summons', 100),
    fetchAllPages(fetchResource, session, '/a_library/characters', 100),
    fetchAllPages(fetchResource, session, '/a_library/summons', 100).catch(() => [])
  ]);

  const charIds = new Set<number>();
  for (const r of libCharsRaw) if (Number(r?.character_id) > 0) charIds.add(Number(r.character_id));
  for (const r of charEpRaw) if (Number(r?.character_id) > 0) charIds.add(Number(r.character_id));
  const summonIds = new Set<number>();
  for (const r of libSumsRaw) if (Number(r?.summon_id) > 0) summonIds.add(Number(r.summon_id));
  for (const r of sumEpRaw) if (Number(r?.summon_id) > 0) summonIds.add(Number(r.summon_id));

  onProgress({ phase: 'catalog', targets: charIds.size + summonIds.size, checked: 0, message: '正在读取角色资料与 R18 剧集锚点…' });

  // Character base profiles (disk-cached) + R18 singular anchor per character (fresh each run).
  const charProfiles = new Map<number, any>();
  const r18CharMap = new Map<number, any>();
  let checkedChars = 0;
  const charIdList = [...charIds];
  await mapLimit(charIdList, 24, async cid => {
    const cacheFile = path.join(cdir, `char_${cid}.json`);
    let prof = readJson(cacheFile, null);
    if (!prof) {
      const r = await apiGet(fetchResource, session, `/characters/${cid}`);
      if (r.status === 200 && r.data) {
        prof = r.data;
        writeJson(cacheFile, prof);
      }
    }
    if (prof) charProfiles.set(cid, prof);
    const r18 = await apiGet(fetchResource, session, `/gacha/harem_episodes/characters/${cid}`);
    if (r18.status === 200 && r18.data?.episode_id) r18CharMap.set(cid, r18.data);
    checkedChars++;
    if (checkedChars % 120 === 0) onProgress({ phase: 'catalog', checked: checkedChars });
  });

  const summonProfiles = new Map<number, any>();
  const r18SumMap = new Map<number, any>();
  const summonIdList = [...summonIds];
  await mapLimit(summonIdList, 24, async sid => {
    const cacheFile = path.join(cdir, `summon_${sid}.json`);
    let prof = readJson(cacheFile, null);
    if (!prof) {
      const r = await apiGet(fetchResource, session, `/summons/${sid}`);
      if (r.status === 200 && r.data) {
        prof = r.data;
        writeJson(cacheFile, prof);
      }
    }
    if (prof) summonProfiles.set(sid, prof);
    const r18 = await apiGet(fetchResource, session, `/gacha/harem_episodes/summons/${sid}`);
    if (r18.status === 200 && r18.data?.episode_id) r18SumMap.set(sid, r18.data);
  });

  // Build episode tasks.
  const taskMap = new Map<string, EpisodeTask>();
  const anchorNumsChar: { n: number; owner: string }[] = [];
  const anchorNumsSum: { n: number; owner: string }[] = [];
  const knownCharAnchorNums = new Set<number>();
  const knownSumAnchorNums = new Set<number>();

  for (const a of charEpRaw) {
    const epId = String(a?.episode_id || '');
    if (!epId) continue;
    const cid = Number(a.character_id);
    const task: EpisodeTask = { epId, owner: `c${cid}`, anchorTitle: String(a.title || ''), isR18: false };
    if (!taskMap.has(epId)) taskMap.set(epId, task);
    const n = Number(epId.split('_')[0]);
    if (Number.isFinite(n)) {
      anchorNumsChar.push({ n, owner: `c${cid}` });
      knownCharAnchorNums.add(n);
    }
  }
  for (const [cid, r18] of r18CharMap) {
    const epId = String(r18.episode_id);
    if (!taskMap.has(epId)) {
      taskMap.set(epId, { epId, owner: `c${cid}`, anchorTitle: String(r18.title || ''), isR18: true });
    }
    const n = Number(epId.split('_')[0]);
    if (Number.isFinite(n) && !knownCharAnchorNums.has(n)) {
      anchorNumsChar.push({ n, owner: `c${cid}` });
      knownCharAnchorNums.add(n);
    }
  }

  for (const a of sumEpRaw) {
    const epId = String(a?.episode_id || '');
    if (!epId) continue;
    const sid = Number(a.summon_id);
    if (!taskMap.has(epId)) taskMap.set(epId, { epId, owner: `u${sid}`, anchorTitle: String(a.title || ''), isR18: false });
    const n = Number(epId.split('_')[0]);
    if (Number.isFinite(n)) {
      anchorNumsSum.push({ n, owner: `u${sid}` });
      knownSumAnchorNums.add(n);
    }
  }
  for (const [sid, r18] of r18SumMap) {
    const epId = String(r18.episode_id);
    if (!taskMap.has(epId)) {
      taskMap.set(epId, { epId, owner: `u${sid}`, anchorTitle: String(r18.title || ''), isR18: true });
    }
    const n = Number(epId.split('_')[0]);
    if (Number.isFinite(n) && !knownSumAnchorNums.has(n)) {
      anchorNumsSum.push({ n, owner: `u${sid}` });
      knownSumAnchorNums.add(n);
    }
  }

  // Bounded small-gap probes to catch secondary R18 episodes per character (like extra affair episodes).
  const addGapCandidates = (anchors: { n: number; owner: string }[], suffix: string, known: Set<number>) => {
    anchors.sort((a, b) => a.n - b.n);
    for (let i = 0; i < anchors.length - 1; i++) {
      const a = anchors[i], b = anchors[i + 1];
      const gap = b.n - a.n;
      if (gap < 2 || gap > 24) continue;
      for (let n = a.n + 1; n < b.n; n++) {
        if (known.has(n)) continue;
        known.add(n);
        const epId = `${n}_${suffix}`;
        if (!taskMap.has(epId)) {
          taskMap.set(epId, { epId, owner: a.owner, anchorTitle: '', isR18: true, isGapExtra: true });
        }
      }
    }
  };
  addGapCandidates(anchorNumsChar, 'harem-character', knownCharAnchorNums);
  addGapCandidates(anchorNumsSum, 'harem-summon', knownSumAnchorNums);

  // Main story episodes 1..400 (disk-cached 200s; non-200s just probed once per run).
  for (let n = 1; n <= 400; n++) {
    const epId = `${n}_main`;
    if (!taskMap.has(epId)) taskMap.set(epId, { epId, owner: 'main', anchorTitle: '', isR18: false, isMain: true });
  }

  onProgress({ phase: 'episodes', targets: taskMap.size, checked: 0, message: '正在解析剧集场景列表（首次全量约需数分钟）…' });

  const tasks = [...taskMap.values()];
  const episodeBodies = new Map<string, any>();
  let epChecked = 0;
  await mapLimit(tasks, 24, async task => {
    const cacheSub = `ep_${safeName(task.epId)}.json`;
    let body = readJson(path.join(cdir, cacheSub), null);
    if (!body) {
      const r = await apiGet(fetchResource, session, `/episodes/${encodeURIComponent(task.epId)}`, { retries: 2 });
      if (r.status === 200 && r.data) {
        body = r.data;
        writeJson(path.join(cdir, cacheSub), body);
      }
    }
    if (body) {
      const items = flattenEpisode(body);
      if (items.length) episodeBodies.set(task.epId, body);
    }
    epChecked++;
    if (epChecked % 200 === 0) onProgress({ phase: 'episodes', checked: epChecked });
  });

  // Aggregate scenario/harem items with merged owners and titles.
  interface RawAgg {
    scenarioId: string;
    kind: 'scenario' | 'harem';
    R: string;
    owners: Set<string>;
    order: number;
    title: string;
    isR18: boolean;
    isMain: boolean;
  }
  const aggMap = new Map<string, RawAgg>();
  for (const task of tasks) {
    const body = episodeBodies.get(task.epId);
    if (!body) continue;
    const items = flattenEpisode(body);
    let idx = 0;
    for (const it of items) {
      idx++;
      const key = `${it.kind}:${it.scenarioId}`;
      let agg = aggMap.get(key);
      if (!agg) {
        agg = {
          scenarioId: it.scenarioId, kind: it.kind, R: it.R,
          owners: new Set<string>(), order: 0,
          title: '', isR18: task.isR18, isMain: !!task.isMain
        };
        aggMap.set(key, agg);
      }
      if (!task.isGapExtra) {
        agg.owners.add(task.owner);
        if (!agg.title && task.anchorTitle) agg.title = task.anchorTitle;
      } else if (!agg.owners.size) {
        agg.owners.add(task.owner);
      }
      if (agg.isMain) agg.isR18 = it.kind === 'harem';
      const orderNum = Number(it.scenarioId.split('_')[0]) || idx;
      if (!agg.order || (task.isGapExtra === false && orderNum < agg.order)) agg.order = orderNum;
    }
  }

  // Fill missing titles and is_r18 / scenario_path via /scenarios/{id} or /harem_scenes/{id}.
  const needMeta = [...aggMap.values()].filter(a => !a.title || (a.kind === 'scenario' && a.isMain));
  onProgress({ phase: 'indexing', targets: needMeta.length, checked: 0, message: '正在补全剧本标题与类型…' });
  let metaChecked = 0;
  await mapLimit(needMeta, 24, async agg => {
    const sub = agg.kind === 'scenario' ? `scen_${safeName(agg.scenarioId)}.json` : `hscene_${safeName(agg.scenarioId)}.json`;
    let info = readJson(path.join(cdir, sub), null);
    if (!info) {
      const prefix = agg.kind === 'scenario' ? '/scenarios/' : '/harem_scenes/';
      const r = await apiGet(fetchResource, session, prefix + encodeURIComponent(agg.scenarioId), { retries: 2 });
      if (r.status === 200 && r.data) {
        info = r.data;
        writeJson(path.join(cdir, sub), info);
      }
    }
    if (info) {
      if (!agg.title && info.title) agg.title = info.title;
      if (info.is_r18 !== undefined) agg.isR18 = Boolean(info.is_r18);
      if (agg.kind === 'scenario' && typeof info.scenario_path === 'string' && !info.scenario_path.endsWith('.ks')) {
        agg.kind = 'harem';
      }
    }
    metaChecked++;
    if (metaChecked % 100 === 0) onProgress({ phase: 'indexing', checked: metaChecked });
  });

  // Filter aggMap entries that only came from gap candidates with no real items? Already have items.
  // Ensure non-gap (owner-verified) items have a title fallback.
  for (const agg of aggMap.values()) {
    if (!agg.title) agg.title = agg.scenarioId;
  }

  // Build CatalogCharacter skeletons first (so story char names available for fallback labels).
  const characters: CatalogCharacter[] = [];
  const mainChar: CatalogCharacter = {
    id: 'main', kind: 'main', refId: null, name: '主线剧情',
    description: '神姫PROJECT R 主线全章节剧情（包含未解锁章节，部分主线含 Harem 场景）。', storyIds: []
  };
  characters.push(mainChar);

  const catMap = new Map<string, CatalogCharacter>([['main', mainChar]]);
  for (const [cid, prof] of charProfiles) {
    const id = `c${cid}`;
    const ch: CatalogCharacter = {
      id, kind: 'chara', refId: cid,
      name: String(prof.name || `神姫 #${cid}`),
      description: String(prof.description || ''),
      rare: String(prof.rare || ''),
      elementType: Number(prof.element_type ?? -1),
      storyIds: []
    };
    catMap.set(id, ch);
    characters.push(ch);
  }
  for (const [sid, prof] of summonProfiles) {
    const id = `u${sid}`;
    const ch: CatalogCharacter = {
      id, kind: 'summon', refId: sid,
      name: String(prof.name || `幻獣 #${sid}`),
      description: String(prof.description || ''),
      rare: String(prof.rare || ''),
      elementType: Number(prof.element_type ?? -1),
      storyIds: []
    };
    catMap.set(id, ch);
    characters.push(ch);
  }

  // Compile .ks files (raw ks cached on disk; compiled story JSON written to library/stories).
  const allAgg = [...aggMap.values()].filter(a => a.owners.size > 0);
  allAgg.sort((a, b) => (a.owners.values().next().value || '').localeCompare(b.owners.values().next().value || '') || a.order - b.order);

  onProgress({ phase: 'stories', targets: allAgg.length, checked: 0, message: '正在下载并编译 .ks 剧本…' });
  const stories: CatalogStory[] = [];
  let ksSaved = 0;
  let haremCount = 0;
  let storyChecked = 0;
  let writeSkippedErrors = 0;

  await mapLimit(allAgg, 24, async agg => {
    const primaryOwner = [...agg.owners][0] || 'main';
    const ownerChar = catMap.get(primaryOwner);
    let category: CategoryKind = 'character';
    if (primaryOwner === 'main') category = 'main';
    else if (ownerChar?.kind === 'summon') category = 'summon';
    const charOwnerKeys = category === 'character' ? [...agg.owners].filter(o => catMap.get(o)?.kind === 'chara') : [];
    const finalOwners = charOwnerKeys.length ? [...agg.owners].filter(o => catMap.has(o)) : [primaryOwner];

    const storyKindForId = agg.kind;
    const id = storyIdFor(agg.scenarioId, storyKindForId);
    const file = storyFileRel(id);
    const dir6 = dir6FromResource(agg.R);

    const existing = readJson(path.join(root, 'library', file), null);
    let finalKind: 'ks' | 'harem' = agg.kind === 'scenario' ? 'ks' : 'harem';
    let payload: Record<string, unknown> | null = null;

    if (existing && existing.id === id) {
      finalKind = existing.kind === 'ks' ? 'ks' : 'harem';
      if (finalKind === 'ks' && Array.isArray(existing.frames) && existing.frames.length) {
        payload = { ...existing, title: agg.title, character: finalOwners[0], characters: finalOwners };
      }
    }

    if (!payload && finalKind === 'ks') {
      const ksHash = crypto.createHash('sha256').update(dir6).digest('hex').slice(0, 20);
      const rawCache = path.join(cdir, `ks_${ksHash}.ks`);
      let rawKs: string | null = null;
      if (fs.existsSync(rawCache)) {
        rawKs = fs.readFileSync(rawCache, 'utf8');
      } else {
        const r = await cdnGet(fetchResource, ksFirstUrl(dir6), { retries: 3, timeoutMs: 30000 });
        if (r.status === 200 && r.buf.length) {
          rawKs = r.buf.toString('utf8');
          writeFileSafe(rawCache, rawKs);
        }
      }
      if (rawKs) {
        try {
          const compiled: CompiledKs = compileKs(rawKs, { dir6 });
          finalKind = 'ks';
          payload = {
            ...compiled,
            id,
            title: agg.title,
            scenarioId: agg.scenarioId,
            character: finalOwners[0],
            characters: finalOwners,
            isR18: agg.isR18
          };
          ksSaved++;
        } catch (error) {
          warnings.push(`剧本编译失败 ${agg.scenarioId}：${(error as Error)?.message || error}`);
          writeSkippedErrors++;
        }
      } else {
        finalKind = 'harem';
      }
    }

    // If .ks failed to produce frames and agg was marked scenario, switch to harem pointer.
    if (finalKind === 'ks' && payload && Array.isArray((payload as any).frames) && !(payload as any).frames.length) {
      finalKind = 'harem';
    }

    const label = categoryLabelFor(category, agg.isR18);
    const story: CatalogStory = {
      id: finalKind === 'ks' ? id : storyIdFor(agg.scenarioId, 'harem'),
      title: agg.title,
      scenarioId: agg.scenarioId,
      kind: finalKind,
      dir6,
      character: finalOwners[0],
      characters: finalOwners,
      isR18: agg.isR18,
      category,
      categoryLabel: label,
      order: agg.order,
      file: ''
    };
    story.file = storyFileRel(story.id);
    if (story.kind === 'harem') {
      haremCount++;
      payload = {
        version: 1,
        kind: 'harem',
        id: story.id,
        title: story.title,
        scenarioId: story.scenarioId,
        dir6: story.dir6,
        character: story.character,
        characters: story.characters,
        isR18: story.isR18
      };
    }

    if (writeStories && payload) {
      writeJson(path.join(root, 'library', story.file), payload);
    }
    stories.push(story);
    storyChecked++;
    if (storyChecked % 150 === 0) onProgress({ phase: 'stories', checked: storyChecked });
  });

  // Sort and link stories to characters.
  stories.sort((a, b) => a.order - b.order || a.scenarioId.localeCompare(b.scenarioId));
  const storyById = new Map<string, CatalogStory>();
  for (const st of stories) {
    storyById.set(st.id, st);
    for (const owner of st.characters) {
      const ch = catMap.get(owner);
      if (ch) ch.storyIds.push(st.id);
    }
  }

  // Keep main first, then characters with stories sorted by refId, then summons.
  const sortedCharacters = [
    mainChar,
    ...characters.filter(c => c.kind === 'chara' && c.storyIds.length > 0).sort((a, b) => (a.refId || 0) - (b.refId || 0)),
    ...characters.filter(c => c.kind === 'summon' && c.storyIds.length > 0).sort((a, b) => (a.refId || 0) - (b.refId || 0))
  ];

  onProgress({ phase: 'extracting', message: `目录完成：${sortedCharacters.length} 个角色/合集、${stories.length} 篇剧本（本次编译 .ks ${ksSaved} 篇，H 场景 ${haremCount} 篇）。` });
  void writeSkippedErrors;
  return {
    version: 1,
    game: 'kamipror',
    updatedAt: new Date().toISOString(),
    characters: sortedCharacters,
    stories: storyById.size ? [...storyById.values()] : [],
    warnings
  };
}

function writeFileSafe(file: string, text: string) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  } catch { /* ignore cache write errors */ }
}
