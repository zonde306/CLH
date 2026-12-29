import path from 'node:path';
import { CocosBundle } from './cocos.ts';
import type { CatalogCharacter, FullCatalog, CatalogStory } from './catalog.ts';
import {
  buildAudioAsset, buildCharacterModel, buildStillAnimation, buildSpriteAsset,
  libraryDir, loadScriptData, mergeManifest, safeName, scriptStats
} from './media.ts';
import type { StoryManifest, SpriteEntry } from './media.ts';
import { fileExists, mapLimit, readJson, writeJson, writeFileAtomic } from './source.ts';

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'stories'] as const;

export function manifestStatsForRoot(root: string): Record<string, ManifestStat> {
  return readJson<Record<string, ManifestStat>>(manifestStatsFile(root), {}) || {};
}

export function readCatalog(root: string): FullCatalog | null {
  return readJson<FullCatalog>(path.join(root, 'metadata/catalog.json'), null);
}

export function saveCatalog(root: string, catalog: FullCatalog) {
  writeJson(path.join(root, 'metadata/catalog.json'), catalog);
}

export function localLibraryFile(root: string, rel: string) {
  return path.join(root, rel);
}

function manifestCacheFile(root: string, storyId: string) {
  return path.join(root, 'cache/manifests', `${safeName(storyId)}.json`);
}

export interface ManifestStat { count: number; voiceSaved: number; dialogue?: number; voiceTotal?: number }

function manifestStatsFile(root: string) {
  return path.join(root, 'cache/manifest_stats.json');
}

function writeStoryJson(root: string, storyId: string, title: string, scriptData: { tokenData: any[]; loadData: any[] }, manifest: StoryManifest) {
  const libFile = path.join(libraryDir(root), 'stories', `${safeName(storyId)}.json`);
  const payload = {
    format: 'oenshin-adv',
    version: 1,
    id: storyId,
    title,
    tokens: scriptData.tokenData,
    loadData: scriptData.loadData,
    manifest
  };
  writeFileAtomic(libFile, JSON.stringify(payload));
}

/** 预下载全部（或指定范围）剧本原始 JSON 到 library/stories/，使剧本立即可拉取、可播放。 */
export async function precacheScripts(
  bundle: CocosBundle,
  root: string,
  catalog: FullCatalog,
  options: { ids?: string[]; onProgress?: (patch: Record<string, unknown>) => void } = {}
): Promise<{ cached: number; failed: number }> {
  if (!bundle.raw) await bundle.init({ onProgress: m => options.onProgress?.({ phase: 'client', note: m }) });
  const filter = options.ids?.length ? new Set(options.ids.map(String)) : null;
  const targets = catalog.stories.filter(s => !filter || filter.has(String(s.id)) || filter.has(String(s.scriptId)));
  let cached = 0, failed = 0, done = 0;
  const mStats: Record<string, ManifestStat> = readJson(manifestStatsFile(root), {}) || {};
  await mapLimit(targets, 20, async st => {
    try {
      const sd = await loadScriptData(bundle, root, st.scriptId);
      if (sd) {
        const prevM = readJson<StoryManifest>(manifestCacheFile(root, st.id), null);
        const manifest = mergeManifest(prevM, null);
        writeStoryJson(root, st.id, st.title, sd, manifest);
        const stats = scriptStats(sd);
        st.dialogue = stats.dialogue;
        (st as CatalogStory & { voiceTotal?: number }).voiceTotal = stats.voiceTotal;
        let mCount = 0;
        for (const k of Object.keys(manifest) as (keyof StoryManifest)[]) mCount += Object.keys(manifest[k]).length;
        mStats[String(st.id)] = { count: mCount, voiceSaved: Object.keys(manifest.vo).length, dialogue: stats.dialogue, voiceTotal: stats.voiceTotal };
        writeJson(manifestStatsFile(root), mStats);
        cached++;
      } else failed++;
    } catch {
      failed++;
    }
    done++;
    if (done % 100 === 0 || done === targets.length) {
      options.onProgress?.({ phase: 'scripts', checked: done, targets: targets.length, note: `缓存剧本 ${done}/${targets.length}（成功 ${cached}，失败 ${failed}）` });
    }
  });
  saveCatalog(root, catalog);
  return { cached, failed };
}

function selectStoriesForScope(catalog: FullCatalog, options: { charaIds?: string[]; ids?: string[]; scope: string }) {
  const cardMap = new Map(catalog.characters.map(c => [c.id, c]));
  const storyMap = new Map(catalog.stories.map(s => [String(s.id), s]));
  const idsFilter = options.ids?.length
    ? new Set(options.ids.flatMap(x => String(x).split(/[\s,，;]+/).map(v => v.trim()).filter(Boolean)))
    : null;

  let cards: CatalogCharacter[];
  if (options.charaIds?.length) {
    cards = [];
    for (const cid of options.charaIds) {
      const direct = cardMap.get(cid);
      if (direct) { cards.push(direct); continue; }
      const byUnit = cardMap.get(`u_${cid}`);
      if (byUnit) cards.push(byUnit);
    }
  } else {
    cards = catalog.characters;
  }

  const storySet = new Map<string, CatalogStory>();
  for (const card of cards) {
    for (const sid of card.stories) {
      const st = storyMap.get(String(sid));
      if (st) storySet.set(String(st.id), st);
    }
  }
  if (idsFilter) {
    const explicit = new Set<string>();
    for (const id of idsFilter) {
      if (storyMap.has(id)) explicit.add(id);
      const card = cardMap.get(id) || cardMap.get(`u_${id}`);
      if (card) for (const sid of card.stories) explicit.add(String(sid));
    }
    if (explicit.size) {
      storySet.clear();
      for (const id of explicit) {
        const st = storyMap.get(id);
        if (st) storySet.set(String(st.id), st);
      }
    } else if (options.charaIds?.length || cards.length) {
      // 若 ids 完全匹配不到且未指定角色则不额外过滤
      if (!options.charaIds?.length) {
        for (const k of storySet.keys()) if (!idsFilter.has(k)) storySet.delete(k);
      }
    }
  }
  return { cards: cards.filter(c => storySet.size ? true : scopeOnlyPortraits(c, options.scope)), stories: [...storySet.values()] };
}

function scopeOnlyPortraits(_c: CatalogCharacter, scope: string) {
  return scope === 'portraits';
}

/** 下载角色头像 / 立绘（illust_unit + 舞台模型预览 + 封面背景）。 */
async function collectPortraitsForCards(
  bundle: CocosBundle,
  root: string,
  cards: CatalogCharacter[],
  onProgress: (patch: Record<string, unknown>) => void
) {
  const libRoot = libraryDir(root);
  const iconDir = path.join(libRoot, 'media/icons');
  const portDir = path.join(libRoot, 'media/portraits');
  let done = 0, downloaded = 0;

  await mapLimit(cards, 10, async card => {
    try {
      // 1. 头像 icon
      const iconBase = path.join(iconDir, safeName(card.id));
      const hasIcon = ['.webp', '.jpg', '.png'].some(e => fileExists(iconBase + e));
      if (!hasIcon && card.iconPathHint) {
        const u = bundle.pathToUidx.get(card.iconPathHint);
        if (u !== undefined) {
          const sf = await bundle.getAsset(u);
          const r = await bundle.extractSpriteFrame(sf, iconBase + '.webp', 'webp', 90);
          if (r) downloaded++;
        }
      }
      // main 卡封面图作为头像/立绘
      if (card.coverBgHint) {
        const coverBase = path.join(portDir, `${safeName(card.id)}_cover`);
        if (!['.jpg', '.webp'].some(e => fileExists(coverBase + e))) {
          const sr = await buildSpriteAsset(bundle, root, 'bg', card.coverBgHint);
          if (sr?.entry?.file) {
            const srcAbs = path.join(libRoot, sr.entry.file);
            const fs = await import('node:fs');
            if (fileExists(srcAbs)) fs.copyFileSync(srcAbs, coverBase + (srcAbs.endsWith('.png') || srcAbs.endsWith('.webp') ? '.webp' : '.jpg'));
          }
        }
      }
      // 2. 武将全身立绘 illust_unit
      if (card.kind === 'unit' && card.unitId) {
        for (const suffix of ['_0', '_1']) {
          const p = `sprite/unit/illust_unit/ch_${card.unitId}${suffix}`;
          const u = bundle.pathToUidx.get(p);
          if (u === undefined) continue;
          const outFile = path.join(portDir, `${safeName(card.id)}${suffix}.webp`);
          const sf = await bundle.getAsset(u);
          await bundle.extractSpriteFrame(sf, outFile, 'webp', 90);
          if (fileExists(outFile)) downloaded++;
        }
      }
    } catch (err) {
      console.error(`[oenshinshix] 立绘/头像拉取失败 ${card.id}: ${(err as Error)?.message || err}`);
    }
    done++;
    if (done % 10 === 0 || done === cards.length) {
      onProgress({ phase: 'portraits', checked: done, targets: cards.length, portraitChecked: done, portraitTargets: cards.length, saved: downloaded, note: `立绘与头像 ${done}/${cards.length}` });
    }
  });
}

/** 主资源拉取：按范围与目标角色/剧本下载媒体并写入 manifest 缓存与 story JSON。 */
export async function collectResources(options: {
  root: string;
  catalog: FullCatalog;
  fetchResource: any;
  charaIds?: string[];
  ids?: string;
  scope: string;
  retryMissing?: boolean;
  onProgress?: (patch: Record<string, unknown>) => void;
}): Promise<{ failed: number; targets: number }> {
  const { root, catalog, fetchResource, scope } = options;
  const onProgress = options.onProgress || (() => {});
  const bundle = new CocosBundle(root, fetchResource);
  await bundle.init();

  const idList = options.ids ? options.ids.split(/[\s,，;]+/).map(s => s.trim()).filter(Boolean) : undefined;
  const { cards, stories } = selectStoriesForScope(catalog, { charaIds: options.charaIds, ids: idList, scope });

  // 先补齐立绘/头像（全部范围或立绘范围）
  if (scope === 'all' || scope === 'portraits') {
    onProgress({ phase: 'portraits', state: 'running', checked: 0, targets: cards.length, note: `拉取立绘与头像（${cards.length} 角色）` });
    await collectPortraitsForCards(bundle, root, cards, onProgress);
    if (scope === 'portraits') return { failed: 0, targets: cards.length };
  }

  const manifestStats: Record<string, ManifestStat> = readJson(manifestStatsFile(root), {}) || {};
  const audioIndex: Record<string, string> = readJson(path.join(root, 'metadata/audio_index.json'), {}) || {};
  const spriteCache = new Map<string, { entry: SpriteEntry; meta: unknown } | null>();
  const modelCache = new Map<string, string | null>();
  const stillAnimCache = new Map<string, string | null>();

  const doBgStill = scope === 'cg' || scope === 'stories' || scope === 'all';
  const doFullStory = scope === 'stories' || scope === 'all';

  let checked = 0, failed = 0, savedCount = 0;
  const total = stories.length;
  onProgress({ phase: doFullStory ? 'stories' : 'cg', state: 'running', checked: 0, targets: total, note: `处理剧情媒体 ${total} 篇` });

  await mapLimit(stories, 6, async st => {
    const mFile = manifestCacheFile(root, st.id);
    const manifest = mergeManifest(readJson<StoryManifest>(mFile, null), null);
    let sd = readJson<{ tokenData: any[]; loadData: any[] }>(path.join(root, 'cache/scripts', `${safeName(st.scriptId)}.json`), null);
    if (!sd) {
      try { sd = await loadScriptData(bundle, root, st.scriptId); } catch { sd = null; }
    }
    if (!sd) {
      failed++;
      checked++;
      return;
    }
    const { tokenData, loadData } = sd;
    try {
      if (doBgStill) {
        const jobs: { kind: 'bg' | 'still' | 'sprite'; id: string }[] = [];
        const seenKey = new Set<string>();
        const pushSprite = (k: 'bg' | 'still' | 'sprite', id: string) => {
          const key = `${k}:${id}`;
          if (seenKey.has(key)) return;
          seenKey.add(key);
          jobs.push({ kind: k, id });
        };
        for (const l of loadData) {
          const t = Number(l?.type);
          const k: 'bg' | 'still' | 'sprite' | null = t === 1 ? 'bg' : t === 2 ? 'still' : t === 8 ? 'sprite' : null;
          if (!k) continue;
          for (const raw of [l.id, l.name]) {
            if (raw === undefined || raw === null || raw === '') continue;
            const key = `${k}:${String(raw)}`;
            if (seenKey.has(key)) continue;
            pushSprite(k, String(raw));
          }
        }
        for (const t of tokenData) {
          if (t?.type === 1 && t.commandIdx === 1 && Array.isArray(t.params)) {
            const k = String(t.params[0]);
            if ((k === 'bg' || k === 'still' || k === 'sprite') && t.params[3] !== undefined && t.params[3] !== null) {
              pushSprite(k, String(t.params[3]));
            }
          }
        }
        await mapLimit(jobs, 8, async j => {
          try {
            const r = await buildSpriteAsset(bundle, root, j.kind, j.id, spriteCache);
            if (r?.entry) manifest[j.kind][j.id] = r.entry;
          } catch (err) {
            console.error(`[oenshinshix] ${j.kind} ${j.id} 失败: ${(err as Error)?.message || err}`);
          }
        });
      }

      if (doFullStory) {
        // 收集 loadData + 命令中出现的资产 ID
        const charaIds = new Set<string>();
        const animIds = new Set<string>();
        const bgmIds = new Set<string>();
        const seIds = new Set<string>();
        const voIds = new Set<string>();
        for (const l of loadData) {
          const t = Number(l?.type);
          const val = l?.id ?? l?.name;
          if (val === undefined || val === null || val === '') continue;
          const s = String(val);
          if (t === 0) charaIds.add(s);
          else if (t === 10) animIds.add(s);
          else if (t === 4) bgmIds.add(s);
          else if (t === 5) seIds.add(s);
          else if (t === 6) voIds.add(s);
        }
        for (const t of tokenData) {
          if (t?.type !== 1 || !Array.isArray(t.params)) continue;
          if (t.commandIdx === 1) {
            const kind = String(t.params[0]);
            const id = t.params[3];
            if (id === undefined || id === null) continue;
            if (kind === 'chara') charaIds.add(String(id));
            else if (kind === 'bg' || kind === 'still' || kind === 'sprite') {
              // SET 的 bg/still/sprite 若未在 loadData 中，在下方补充下载
            }
          } else if (t.commandIdx === 42 && t.params[0] !== undefined) {
            animIds.add(String(t.params[0]));
          } else if (t.commandIdx === 12) {
            const k = String(t.params[0]), id = t.params[3];
            if (id === undefined || id === null) continue;
            if (k === 'bgm') bgmIds.add(String(id));
            else if (k === 'se') seIds.add(String(id));
            else if (k === 'vo') voIds.add(String(id));
          } else if (t.commandIdx === 37 || t.commandIdx === 38) {
            // AUDIO_FADE_IN / AUDIO_FADE_OUT: params 含类型字符串 bgm/se 与资产 id
            const k = String(t.params[0] || '');
            for (const p of t.params) {
              if (typeof p !== 'string' || p === 'bgm' || p === 'se' || p === 'vo') continue;
              if (k === 'se' || k === 'se_browser') seIds.add(String(p));
              else bgmIds.add(String(p));
            }
          }
        }

        // 立绘模型（含 SET 里未列在 loadData 的情况由 loadData 为主）
        const cArr = [...charaIds];
        await mapLimit(cArr, 4, async cid => {
          try {
            let rel = modelCache.get(cid);
            if (rel === undefined) {
              const built = await buildCharacterModel(bundle, root, cid);
              rel = built ? built.relPath : null;
              modelCache.set(cid, rel);
            }
            if (rel) {
              manifest.chara[cid] = rel;
              savedCount++;
            }
          } catch (err) {
            console.error(`[oenshinshix] chara ${cid} 失败: ${(err as Error)?.message || err}`);
          }
        });

        // H 动画
        for (const aid of animIds) {
          try {
            let rel = stillAnimCache.get(aid);
            if (rel === undefined) {
              const built = await buildStillAnimation(bundle, root, aid);
              rel = built ? built.relPath : null;
              stillAnimCache.set(aid, rel);
            }
            if (rel) {
              manifest.stillAnim[aid] = rel;
              savedCount++;
            }
          } catch (err) {
            console.error(`[oenshinshix] stillAnim ${aid} 失败: ${(err as Error)?.message || err}`);
          }
        }

        // 音频（并发 16）
        const audioJobs: { kind: 'bgm' | 'se' | 'voice'; field: 'bgm' | 'se' | 'vo'; id: string }[] = [];
        for (const id of bgmIds) audioJobs.push({ kind: 'bgm', field: 'bgm', id });
        for (const id of seIds) audioJobs.push({ kind: 'se', field: 'se', id });
        for (const id of voIds) audioJobs.push({ kind: 'voice', field: 'vo', id });
        await mapLimit(audioJobs, 16, async j => {
          try {
            if (manifest[j.field][j.id]) {
              const f = path.join(libraryDir(root), manifest[j.field][j.id]);
              if (fileExists(f)) return;
            }
            const rel = await buildAudioAsset(bundle, root, j.kind, j.id, st.scriptId, audioIndex);
            if (rel) {
              manifest[j.field][j.id] = rel;
              savedCount++;
            }
          } catch (err) {
            console.error(`[oenshinshix] audio ${j.id} 失败: ${(err as Error)?.message || err}`);
          }
        });
      }

      // 持久化 manifest 与统计
      writeJson(mFile, manifest);
      writeJson(path.join(root, 'metadata/audio_index.json'), audioIndex);
      writeStoryJson(root, st.id, st.title, sd, manifest);
      let count = 0;
      for (const key of Object.keys(manifest) as (keyof StoryManifest)[]) count += Object.keys(manifest[key]).length;
      manifestStats[String(st.id)] = { count, voiceSaved: Object.keys(manifest.vo).length, dialogue: (manifestStats[String(st.id)] as ManifestStat | undefined)?.dialogue, voiceTotal: (manifestStats[String(st.id)] as ManifestStat | undefined)?.voiceTotal };
      writeJson(manifestStatsFile(root), manifestStats);
    } catch (err) {
      failed++;
      console.error(`[oenshinshix] 剧本媒体处理失败 ${st.id}: ${(err as Error)?.message || err}`);
    }
    checked++;
    onProgress({
      phase: doFullStory ? 'stories' : 'cg', state: 'running', checked, targets: total,
      mediaChecked: checked, mediaTargets: total, saved: savedCount, failed,
      note: `剧情素材 ${checked}/${total} 篇（累计已存媒体引用 ${savedCount}）`
    });
  });

  writeJson(path.join(root, 'metadata/audio_index.json'), audioIndex);
  writeJson(manifestStatsFile(root), manifestStats);
  return { failed, targets: total };
}
