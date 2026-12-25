import {
  readCatalog, readCollectManifest, saveCollectManifest, mergeCollectEntry,
  type CollectManifestEntry, type CatalogCharacter, type CatalogStory
} from './catalog.ts';
import { ensureUrlMedia, resolveHarem, flushAssetMaps, haremRelDir } from './harem.ts';
import { ensureKsStory } from './ks-story.ts';
import { localLibraryFile, mapLimit, readJson } from './source.ts';

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'stories', 'voices'] as const;

function readLocalLibraryJson(root: string, rel: string): any | null {
  return readJson(localLibraryFile(root, rel), null);
}

function pushUnique(target: string[], targetSet: Set<string>, values: string[], cap: number) {
  for (const v of values) {
    if (!v || targetSet.has(v)) continue;
    targetSet.add(v);
    target.push(v);
    if (target.length >= cap) break;
  }
}

export async function collectResources(opts: {
  root: string;
  fetchResource: any;
  scope: string;
  charaIds?: string[];
  ids?: string;
  all?: boolean;
  onProgress?: (patch: any) => void;
}): Promise<{ saved: number; failed: number; errors: string[]; roles: string[] }> {
  const { root, fetchResource, scope } = opts;
  const onProgress = opts.onProgress || (() => {});
  const catalog = readCatalog(root);
  if (!catalog.characters.length) throw new Error('角色目录为空，请先点击「更新目录」同步角色与剧情目录。');

  const tokenSet = new Set<string>();
  for (const id of opts.charaIds || []) if (id) tokenSet.add(String(id).trim());
  if (opts.ids) for (const t of String(opts.ids).split(/[\s,，;]+/)) if (t.trim()) tokenSet.add(t.trim());

  const wantAll = opts.all === true || tokenSet.has('all');
  const targets: CatalogCharacter[] = catalog.characters.filter(cc => {
    if (wantAll) return true;
    return tokenSet.has(cc.id) || (cc.refId !== null && tokenSet.has(String(cc.refId)));
  });
  if (!targets.length) throw new Error('没有找到匹配的角色编号（示例：c1、u1、main，或纯数字神姫 ID）。');

  const storyById = new Map<string, CatalogStory>(catalog.stories.map(s => [s.id, s]));
  const manifest = readCollectManifest(root);
  let saved = 0;
  let failed = 0;
  const errors: string[] = [];

  const fetchMany = async (urls: string[]): Promise<void> => {
    let finished = 0;
    await mapLimit(urls, 10, async u => {
      try {
        const rel = await ensureUrlMedia(root, fetchResource, u);
        if (rel) {
          saved++;
        } else {
          failed++;
          if (errors.length < 40) errors.push(`下载失败：${u}`);
        }
      } catch (error) {
        failed++;
        if (errors.length < 40) errors.push(`${(error as Error)?.message || error}`);
      }
      finished++;
      if (finished % 10 === 0 || finished === urls.length) onProgress({ phase: 'stories', checked: finished, targets: urls.length, saved, failed, message: `已处理 ${finished}/${urls.length} 个媒体文件…` });
    });
  };

  onProgress({ phase: 'collect', scope, targets: targets.length, checked: 0, saved, failed, roles: targets.map(c => c.id) });

  for (let i = 0; i < targets.length; i++) {
    const cc = targets[i];
    const stories = cc.storyIds.map(id => storyById.get(id)).filter(Boolean) as CatalogStory[];
    const add: CollectManifestEntry = { portraitUrls: [], cgUrls: [], voiceUrls: [], voiceFiles: [] };
    const addVoiceSet = new Set<string>();
    const addPortraitSet = new Set<string>();
    const addCgSet = new Set<string>();

    const allMediaUrls = new Set<string>();

    const ksStories = stories.filter(s => s.kind === 'ks');
    const haremStories = stories.filter(s => s.kind === 'harem');

    const ksCap = scope === 'stories' || scope === 'all' ? ksStories.length : 40;
    let ksConsidered = 0;
    for (const st of ksStories) {
      if (ksConsidered >= ksCap) break;
      ksConsidered++;
      let data: any = readLocalLibraryJson(root, st.file);
      if (!data || !Array.isArray(data.frames)) {
        try {
          const ensured = await ensureKsStory(root, fetchResource, {
            id: st.id, title: st.title, scenarioId: st.scenarioId, dir6: st.dir6,
            character: st.character, characters: st.characters, isR18: st.isR18, file: st.file
          });
          data = ensured.data;
        } catch (error) {
          failed++;
          if (errors.length < 40) errors.push(`${st.title}：${(error as Error)?.message || error}`);
          continue;
        }
      }

      if (scope === 'portraits') {
        pushUnique(add.portraitUrls!, addPortraitSet, data.portraitUrls || [], 120);
        continue;
      }
      if (scope === 'cg') {
        const bgs: string[] = [];
        for (const f of data.frames) {
          if (typeof f.bg === 'number' && f.bg >= 0 && data.urls?.[f.bg]) bgs.push(data.urls[f.bg]);
        }
        pushUnique(add.cgUrls!, addCgSet, [...new Set(bgs)], 120);
        continue;
      }
      if (scope === 'voices') {
        const voices: string[] = [];
        for (const f of data.frames) {
          if (typeof f.voice === 'number' && f.voice >= 0 && data.audio?.[f.voice]) voices.push(data.audio[f.voice]);
        }
        pushUnique(add.voiceUrls!, addVoiceSet, [...new Set(voices)], 10000);
        continue;
      }
      // stories / all: cache every referenced image and audio in these stories.
      pushUnique(add.portraitUrls!, addPortraitSet, data.portraitUrls || [], 100000);
      for (const u of data.urls || []) allMediaUrls.add(u);
      for (const u of data.audio || []) allMediaUrls.add(u);
      for (const u of data.urls || []) if (u.includes('/bgimage/')) pushUnique(add.cgUrls!, addCgSet, [u], 100000);
    }

    for (const st of haremStories) {
      try {
        if (scope === 'cg') {
          const hashRel = haremRelDir(st.dir6);
          const desc = readLocalLibraryJson(root, `${hashRel}/descriptor.json`);
          if (desc?.mode === 'film' && desc.manifest) {
            const man = readLocalLibraryJson(root, desc.manifest);
            const films: string[] = [];
            for (const f of man?.frames || []) for (const film of f.films || []) films.push(film);
            pushUnique(add.cgUrls!, addCgSet, [...new Set(films)], 300);
          }
          continue;
        }
        if (scope !== 'stories' && scope !== 'all') continue;

        const desc = await resolveHarem(root, fetchResource, st.dir6);
        if (desc.mode === 'ksd' && desc.bundle) {
          const bundle = readLocalLibraryJson(root, desc.bundle);
          const vfiles = (bundle?.steps || []).map((s: any) => String(s.voice || '')).filter(Boolean) as string[];
          pushUnique(add.voiceFiles!, new Set(add.voiceFiles), vfiles, 100000);
        } else if (desc.mode === 'film' && desc.manifest) {
          const man = readLocalLibraryJson(root, desc.manifest);
          const filmMedia = new Set<string>();
          const filmVoices: string[] = [];
          for (const f of man?.frames || []) {
            for (const film of f.films || []) {
              filmMedia.add(film);
              pushUnique(add.cgUrls!, addCgSet, [film], 100000);
            }
            if (f.voice) {
              filmMedia.add(f.voice);
              filmVoices.push(f.voice);
            }
            if (f.bgm) filmMedia.add(f.bgm);
          }
          pushUnique(add.voiceUrls!, addVoiceSet, filmVoices, 100000);
          for (const u of filmMedia) allMediaUrls.add(u);
        }
      } catch (error) {
        failed++;
        if (errors.length < 40) errors.push(`${st.title}: ${(error as Error)?.message || error}`);
      }
    }

    let urlsToFetch: string[] = [...allMediaUrls];
    if (scope === 'portraits') urlsToFetch = [...(add.portraitUrls || [])];
    else if (scope === 'cg') urlsToFetch = [...(add.cgUrls || [])];
    else if (scope === 'voices') urlsToFetch = [...(add.voiceUrls || [])];

    if (urlsToFetch.length) await fetchMany(urlsToFetch);

    manifest[cc.id] = mergeCollectEntry(manifest[cc.id], add);
    saveCollectManifest(root, manifest);
    flushAssetMaps();
    onProgress({ phase: 'collect', scope, checked: i + 1, targets: targets.length, saved, failed, roles: [cc.id] });
  }

  flushAssetMaps();
  return { saved, failed, errors, roles: targets.map(c => c.id) };
}
