import path from 'node:path';
import { libraryDir, safeName } from './media.ts';
import { manifestStatsForRoot, readCatalog } from './collect.ts';
import type { ManifestStat } from './collect.ts';
import { fileExists, readJson, writeJson } from './source.ts';
import type { StoryManifest } from './media.ts';

function findIconFile(root: string, cardId: string): string | null {
  for (const ext of ['.webp', '.jpg', '.png']) {
    const rel = `media/icons/${safeName(cardId)}${ext}`;
    if (fileExists(path.join(libraryDir(root), rel))) return rel;
  }
  return null;
}

/** 从本地已缓存剧本与 manifest 生成 library/index.json（不访问网络）。 */
export async function extractLibrary(root: string, onProgress: (patch: Record<string, unknown>) => void = () => {}): Promise<{ stats: Record<string, number> }> {
  const catalog = readCatalog(root) || { version: 1 as const, game: 'oenshinshix' as const, updatedAt: '', bundleVer: '', characters: [], stories: [], stats: { units: 0, scriptsInBundle: 0, stories: 0 } };
  const mStats = manifestStatsForRoot(root);
  const libRoot = libraryDir(root);

  const storyMetaById = new Map<string, any>();
  const storiesOut: any[] = [];
  let portraitsTotal = 0, cgTotal = 0;

  const charaModelOkCache = new Map<string, boolean>();
  const animModelOkCache = new Map<string, boolean>();
  const hasModelWithFiles = (rel: string, kind: 'chara' | 'anim'): boolean => {
    const cache = kind === 'chara' ? charaModelOkCache : animModelOkCache;
    if (cache.has(rel)) return cache.get(rel)!;
    let ok = fileExists(path.join(libRoot, rel));
    if (ok) {
      const j = readJson<any>(path.join(libRoot, rel), null);
      if (kind === 'chara') {
        ok = Boolean(j) && Array.isArray(j.bodies) && j.bodies.length > 0 && j.bodies.every((b: any) => b?.file && fileExists(path.join(libRoot, b.file)));
      } else {
        const frames = j?.anim1 || j?.wait1;
        const first = Array.isArray(frames) ? frames[0] : frames;
        ok = Boolean(j) && Boolean(first) && fileExists(path.join(libRoot, first));
      }
    }
    cache.set(rel, ok);
    return ok;
  };

  for (const st of catalog.stories) {
    const stFile = path.join(libRoot, 'stories', `${safeName(st.id)}.json`);
    const downloaded = fileExists(stFile);
    const ms: ManifestStat = mStats[String(st.id)] || { count: 0, voiceSaved: 0 };
    const voiceTotal = st.voiceTotal ?? ms.voiceTotal ?? 0;
    let missingAssets = 0;
    if (downloaded) {
      const sj = readJson<{ manifest?: Partial<StoryManifest> }>(stFile, null);
      const m = sj?.manifest || {};
      for (const bg of Object.values(m.bg || {})) if (bg?.file && !fileExists(path.join(libRoot, bg.file))) missingAssets++;
      for (const stl of Object.values(m.still || {})) if (stl?.file && !fileExists(path.join(libRoot, stl.file))) missingAssets++;
      for (const rel of Object.values(m.chara || {})) {
        const r = typeof rel === 'string' ? rel : '';
        if (!r || !hasModelWithFiles(r, 'chara')) missingAssets++;
      }
      for (const rel of Object.values(m.stillAnim || {})) {
        const r = typeof rel === 'string' ? rel : '';
        if (!r || !hasModelWithFiles(r, 'anim')) missingAssets++;
      }
    }
    const complete = ms.count > 0 && missingAssets === 0;
    const meta = {
      id: String(st.id),
      title: st.title,
      character: st.character,
      characters: st.characters,
      category: st.category,
      categoryLabel: st.categoryLabel,
      adult: Boolean(st.adult),
      tags: [st.adult ? '含成人内容' : '全年龄', complete ? '完整' : '缺媒体'],
      missingAssets,
      dialogue: st.dialogue || ms.dialogue || 0,
      voiceTotal,
      voiceSaved: ms.voiceSaved || 0,
      downloaded,
      complete,
      file: `stories/${safeName(st.id)}.json`,
      scriptFormat: 'json'
    };
    storyMetaById.set(String(st.id), meta);
    storiesOut.push(meta);
  }

  onProgress({ phase: 'extracting', checked: 0, targets: catalog.characters.length, state: 'running' });
  let checked = 0;
  const charactersOut = catalog.characters.map(card => {
    const icon = findIconFile(root, card.id);
    const portraits: { file: string; label: string; phase: string }[] = [];
    const addPortrait = (rel: string, label: string, phase: string) => {
      if (fileExists(path.join(libRoot, rel))) portraits.push({ file: rel, label, phase });
    };
    if (card.kind === 'unit') {
      addPortrait(`media/portraits/${safeName(card.id)}_0.webp`, '立绘 1', 'illust_0');
      addPortrait(`media/portraits/${safeName(card.id)}_1.webp`, '立绘 2', 'illust_1');
    }
    addPortrait(`media/portraits/${safeName(card.id)}_cover.jpg`, '封面插画', 'cover');
    addPortrait(`media/portraits/${safeName(card.id)}_cover.webp`, '封面插画', 'cover_webp');

    const cg: { file: string; label: string }[] = [];
    const voices: { file: string; label: string }[] = [];
    const seenCg = new Set<string>(), seenVo = new Set<string>();
    let downloadedStories = 0;
    for (const sid of card.stories) {
      const meta = storyMetaById.get(String(sid));
      if (!meta?.downloaded || !meta?.complete) continue;
      const ms = mStats[String(sid)];
      if (!ms || ms.count === 0) continue;
      downloadedStories++;
      const sj = readJson<{ manifest?: Partial<StoryManifest> }>(path.join(libRoot, 'stories', `${safeName(sid)}.json`), null);
      const m = sj?.manifest;
      if (!m) continue;
      for (const bg of Object.values(m.bg || {})) {
        if (bg?.file && !seenCg.has(bg.file) && cg.length < 160) {
          seenCg.add(bg.file);
          cg.push({ file: bg.file, label: `${storyMetaById.get(String(sid))?.title || '背景'} · 背景` });
        }
      }
      for (const stl of Object.values(m.still || {})) {
        if (stl?.file && !seenCg.has(stl.file) && cg.length < 160) {
          seenCg.add(stl.file);
          cg.push({ file: stl.file, label: `${storyMetaById.get(String(sid))?.title || 'CG'}` });
        }
      }
      for (const vo of Object.values(m.vo || {})) {
        if (typeof vo === 'string' && !seenVo.has(vo) && voices.length < 400) {
          seenVo.add(vo);
          voices.push({ file: vo, label: vo.split('/').pop() || '语音' });
        }
      }
    }
    portraitsTotal += portraits.length;
    cgTotal += cg.length;
    checked++;
    if (checked % 100 === 0) onProgress({ phase: 'extracting', checked, targets: catalog.characters.length, state: 'running' });

    return {
      id: card.id,
      name: card.name,
      nameJp: card.nameJp || '',
      unitId: card.unitId || '',
      kind: card.kind,
      rarity: card.rarity || 0,
      rarityLabel: card.rarity ? `★${card.rarity}` : '',
      icon: icon || undefined,
      portraits,
      cg,
      voices,
      stories: card.stories.map(String),
      storyCount: card.stories.length,
      collected: portraits.length > 0 || Boolean(icon) || downloadedStories > 0
    };
  });

  const stats = {
    characters: charactersOut.length,
    stories: storiesOut.length,
    downloadedStories: storiesOut.filter(s => s.downloaded).length,
    completeStories: storiesOut.filter(s => s.complete).length,
    portraits: portraitsTotal,
    cg: cgTotal
  };
  const out = {
    version: 1,
    game: 'oenshinshix',
    updatedAt: new Date().toISOString(),
    characters: charactersOut,
    stories: storiesOut,
    stats
  };
  writeJson(path.join(libRoot, 'index.json'), out);
  onProgress({ phase: 'extracting', checked: catalog.characters.length, targets: catalog.characters.length, state: 'running' });
  return { stats };
}
