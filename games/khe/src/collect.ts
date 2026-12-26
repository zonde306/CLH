import fs from 'node:fs';
import path from 'node:path';
import { CDN_RES_BASE } from './config.ts';
import {
  ensureSession, ensureHlsVideoMp4, establishSession, fetchSceneJsonByItem,
  readMediaCache, sdkMiniGamePost
} from './khe-api.ts';
import type { KheSession } from './khe-api.ts';
import { cdnFetch, mapLimit, writeAtomic } from './source.ts';
import { ensureMediaFile } from './media.ts';
import {
  GROUP_H_ALL, allHStories, buildHStoryFile, buildLibraryIndex,
  flattenHScene, loadSeed, localLibraryFile, readLiveStories, writeLiveStories
} from './catalog.ts';
import type { SeedHStory, SeedCharacter } from './catalog.ts';
import type { AnyMap } from './types.ts';

export interface CollectOptions {
  root: string;
  id?: string;
  ids?: string | string[];
  scope: string;
  sessionJson?: unknown;
  all?: boolean;
  onProgress?: (patch: AnyMap) => void;
}

export function markPortraitDownloaded(root: string, modulstr: string): void {
  const p = path.join(root, 'state/portraits-downloaded.json');
  let all: AnyMap = {};
  try { all = JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch { /* none */ }
  all[modulstr] = { downloadedAt: new Date().toISOString() };
  writeAtomic(p, JSON.stringify(all));
}

function parseIds(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[\s,，、;；]+/);
  const out: string[] = [];
  for (const s of list) {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function selectTargets(seedChars: SeedCharacter[], allH: SeedHStory[], id: string, ids: string | string[] | undefined, allFlag: boolean) {
  const charById = new Map(seedChars.map(c => [c.id, c]));
  const selectedIds = new Set<string>();
  if (id && id !== GROUP_H_ALL) selectedIds.add(id);
  for (const s of parseIds(ids)) selectedIds.add(s);

  const targetChars = new Map<string, SeedCharacter>();
  const targetHIds = new Set<string>();
  let allHRequested = Boolean(allFlag);
  if (id === GROUP_H_ALL) allHRequested = true;

  for (const sel of selectedIds) {
    const hByStory = allH.find(h => h.id === sel);
    if (hByStory) {
      targetHIds.add(hByStory.id);
      const owner = charById.get(hByStory.heroId);
      if (owner) targetChars.set(owner.id, owner);
      continue;
    }
    const direct = charById.get(sel) || seedChars.find(c => String(c.sonType) === sel || c.modulstr === sel || c.name === sel);
    if (direct) targetChars.set(direct.id, direct);
  }

  let chars: SeedCharacter[] = [];
  if (allHRequested) {
    const hHeroIds = new Set(allH.map(h => h.heroId));
    chars = seedChars.filter(c => hHeroIds.has(c.id));
  } else if (selectedIds.size === 0) {
    chars = [];
  } else {
    chars = [...targetChars.values()];
  }
  return { chars, targetHIds: [...targetHIds], allHRequested };
}

function writeHStoryFile(root: string, h: SeedHStory): void {
  const dest = localLibraryFile(root, `stories/${h.id}.json`);
  writeAtomic(dest, JSON.stringify(buildHStoryFile(root, h)));
}

async function downloadSkeletonForChar(root: string, c: SeedCharacter): Promise<boolean> {
  const mod = c.modulstr;
  if (!mod) return false;
  const relDir = `res/figure/${mod}`;
  const skeDest = localLibraryFile(root, `${relDir}/bones_ske.json`);
  if (fs.existsSync(skeDest) && fs.statSync(skeDest).size > 20) {
    markPortraitDownloaded(root, mod);
    return true;
  }
  const base = `${CDN_RES_BASE}figure/${mod}`;
  try {
    const skeBuf = await cdnFetch(`${base}/bones_ske.json`, { timeoutMs: 25000 });
    JSON.parse(skeBuf.toString('utf8'));
    const texBuf = await cdnFetch(`${base}/bones_tex.json`, { timeoutMs: 25000 });
    const texJson = JSON.parse(texBuf.toString('utf8'));
    const imgName = path.basename(String(texJson.imagePath || 'bones_tex.png')) || 'bones_tex.png';
    writeAtomic(skeDest, skeBuf);
    writeAtomic(localLibraryFile(root, `${relDir}/bones_tex.json`), texBuf);
    // 若图集真实图片名不同（例如带版本后缀），单独补齐
    let imgBuf: Buffer | null = null;
    try {
      imgBuf = await cdnFetch(`${base}/${imgName}`, { timeoutMs: 30000 });
    } catch {
      imgBuf = await cdnFetch(`${base}/bones_tex.png`, { timeoutMs: 30000 }).catch(() => null);
    }
    if (imgBuf) writeAtomic(localLibraryFile(root, `${relDir}/bones_tex.png`), imgBuf);
    markPortraitDownloaded(root, mod);
    return true;
  } catch {
    // 部分守护灵/特殊单位无骨骼立绘，仅有卡面头像
    return false;
  }
}

export async function collectResources(opts: CollectOptions): Promise<AnyMap> {
  const { root, scope } = opts;
  const onProgress = opts.onProgress || (() => { /* noop */ });
  const seed = loadSeed();
  const allH = allHStories(root);
  const sel = selectTargets(seed.characters, allH, String(opts.id || ''), opts.ids, Boolean(opts.all));

  let session: KheSession | null = null;
  if (opts.sessionJson) session = await establishSession(root, opts.sessionJson);

  let targetStories: SeedHStory[] = [];
  if (sel.allHRequested) targetStories = allH;
  else if (sel.targetHIds.length) {
    targetStories = allH.filter(h => sel.targetHIds.includes(h.id));
  } else if (sel.chars.length) {
    const charIds = new Set(sel.chars.map(c => c.id));
    targetStories = allH.filter(h => charIds.has(h.heroId));
  } else if (scope === 'all' || scope === 'stories') {
    targetStories = allH;
  }

  const doPortraits = scope === 'all' || scope === 'portraits' || scope === 'motions';
  const doStories = scope === 'all' || scope === 'stories';
  const doCg = scope === 'all' || scope === 'cg';
  const doVoices = scope === 'all' || scope === 'voices';
  const doVideos = scope === 'videos';
  const charOnlyTargets = sel.chars;

  let saved = 0;
  let failed = 0;
  let skippedNoSkeleton = 0;
  const errors: AnyMap[] = [];

  if (doPortraits) {
    onProgress({ phase: 'portraits', targets: charOnlyTargets.length, checked: 0, saved: 0, failed: 0 });
    let checked = 0;
    await mapLimit(charOnlyTargets, 6, async c => {
      const ok = await downloadSkeletonForChar(root, c);
      checked++;
      if (ok) saved++;
      else skippedNoSkeleton++;
      onProgress({ phase: 'portraits', targets: charOnlyTargets.length, checked, saved, failed, skippedNoSkeleton });
    });
  }

  if (doStories) {
    onProgress({ phase: 'scripts', targets: targetStories.length, checked: 0 });
    const missingScene = targetStories.filter(h => !h.scene || !h.scene.timeLine);
    if (missingScene.length) {
      session = session || (await ensureSession(root));
      await mapLimit(missingScene, 6, async h => {
        try {
          const scene = await fetchSceneJsonByItem(root, session!, String(h.meta?.resPath || ''));
          h.scene = scene;
        } catch (e: any) {
          errors.push({ story: h.id, error: e?.message || String(e) });
        }
      });
      const live = readLiveStories(root);
      const liveById = new Map(live.hStories.map(h => [h.id, h]));
      for (const h of missingScene) liveById.set(h.id, h);
      writeLiveStories(root, { chatStories: live.chatStories, hStories: [...liveById.values()] });
    }
    let n = 0;
    for (const h of targetStories) {
      try {
        writeHStoryFile(root, h);
        n++;
      } catch { failed++; }
    }
    saved += n;
    onProgress({ phase: 'scripts', targets: targetStories.length, checked: targetStories.length, saved: n });
  }

  if (doCg || doVoices || doVideos) {
    session = session || (await ensureSession(root));
  }

  if (doCg || doVoices) {
    const imgKp = new Set<string>();
    const audKp = new Set<string>();
    for (const h of targetStories) {
      const flat = flattenHScene(h);
      if (doCg) {
        for (const kp of flat.imageKeyPaths) imgKp.add(kp);
        const cover = String(h.meta?.bgImg || '').trim().replace(/^\/+/, '');
        if (cover) imgKp.add(cover.startsWith('khe/') ? cover : `khe/${cover}`);
      }
      if (doVoices) {
        for (const a of flat.audioList) audKp.add(a.keyPath);
      }
    }
    const cacheNow = readMediaCache(root);
    const imgList = [...imgKp].filter(kp => {
      const e = cacheNow[kp];
      return !(e && fs.existsSync(localLibraryFile(root, e.rel)));
    });
    const audList = [...audKp].filter(kp => {
      const e = cacheNow[kp];
      return !(e && fs.existsSync(localLibraryFile(root, e.rel)));
    });
    onProgress({ phase: 'cg', targets: imgList.length + audList.length, checked: 0, saved, failed });
    let checked = 0;
    await mapLimit(imgList, 4, async kp => {
      try {
        await ensureMediaFile(root, kp);
        saved++;
      } catch (e: any) {
        failed++;
        if (errors.length < 20) errors.push({ keyPath: kp, error: e?.message || String(e) });
      }
      checked++;
      onProgress({ phase: 'cg', targets: imgList.length + audList.length, checked, saved, failed });
    });
    onProgress({ phase: 'voices', targets: imgList.length + audList.length, checked, saved, failed });
    await mapLimit(audList, 4, async kp => {
      try {
        await ensureMediaFile(root, kp);
        saved++;
      } catch (e: any) {
        failed++;
        if (errors.length < 20) errors.push({ keyPath: kp, error: e?.message || String(e) });
      }
      checked++;
      onProgress({ phase: 'voices', targets: imgList.length + audList.length, checked, saved, failed });
    });
  }

  if (doVideos) {
    session = session || (await ensureSession(root));
    const vids = new Set<string>();
    for (const h of targetStories) {
      const flat = flattenHScene(h);
      for (const v of flat.videoList) vids.add(v.videoRel);
    }
    const vlist = [...vids];
    onProgress({ phase: 'videos', targets: vlist.length, checked: 0, saved, failed });
    let vi = 0;
    for (const vrel of vlist) {
      try {
        await ensureHlsVideoMp4(root, session!, vrel);
        saved++;
      } catch (e: any) {
        failed++;
        if (errors.length < 20) errors.push({ video: vrel, error: e?.message || String(e) });
      }
      vi++;
      onProgress({ phase: 'videos', targets: vlist.length, checked: vi, saved, failed });
    }
  }

  // 同步刷新所有 H 剧本文件中的已缓存语音计数
  for (const h of targetStories) writeHStoryFile(root, h);
  buildLibraryIndex(root);
  return { saved, failed, skippedNoSkeleton, errors, stats: { storiesProcessed: targetStories.length } };
}

/** 拉取新 H 场景（含未解锁 isUnlock=0 的条目）：遍历全部 H 入口 heroId，按 itemList 差集抓剧本。 */
export async function refreshCatalogFromServer(
  root: string,
  session: KheSession,
  onProgress?: (patch: AnyMap) => void
): Promise<{ added: number; newStories: number; addedIds: string[]; warnings: string[]; failed: number }> {
  const cb = onProgress || (() => { /* noop */ });
  const seed = loadSeed();
  const charById = new Map(seed.characters.map(c => [c.id, c]));
  const heroIds = new Set<string>();
  for (const h of allHStories(root)) heroIds.add(h.heroId);
  const heroList = [...heroIds];

  const existing = allHStories(root);
  const knownItemKeys = new Set(existing.map(h => `${h.heroId}::${String(h.itemId)}`));
  const knownHIds = new Set(existing.map(h => h.id));
  const live = readLiveStories(root);
  const liveById = new Map(live.hStories.map(h => [h.id, h]));

  const freshItems: { heroId: string; item: AnyMap }[] = [];
  const warnings: string[] = [];
  cb({ phase: 'catalog', targets: heroList.length, checked: 0 });
  let checked = 0;
  await mapLimit(heroList, 5, async heroId => {
    try {
      const data = await sdkMiniGamePost('initData2', session, { heroId });
      let list: AnyMap[] = [];
      if (Array.isArray(data)) list = data;
      else if (Array.isArray(data?.itemList)) list = data.itemList;
      for (const item of list) {
        const itemId = String(item?.id ?? '').trim();
        if (!itemId) continue;
        const key = `${heroId}::${itemId}`;
        if (knownItemKeys.has(key)) continue;
        knownItemKeys.add(key);
        freshItems.push({ heroId, item });
      }
    } catch (e: any) {
      warnings.push(`heroId=${heroId} initData2 失败：${e?.message || String(e)}`);
    }
    checked++;
    cb({ phase: 'catalog', targets: heroList.length, checked, found: freshItems.length });
  });

  let newStories = 0;
  let failed = 0;
  const addedIds: string[] = [];
  const addedChars = new Set<string>();
  cb({ phase: 'scripts', targets: freshItems.length, checked: 0, added: 0 });
  let done = 0;
  await mapLimit(freshItems, 4, async ({ heroId, item }) => {
    const itemId = String(item.id);
    const id = `h_${heroId}_${itemId}`;
    const charInfo = charById.get(heroId);
    const meta: AnyMap = {
      heroId,
      itemId,
      bgImg: item.bgImg || '',
      isUnlock: item.isUnlock ?? 0,
      resType: String(item.resType || '2'),
      resPath: String(item.resPath || ''),
      unlockDesc: String(item.unlockDesc || item.popTxt || ''),
      sort: item.sort || 0,
      heroName: charInfo?.name || heroId
    };
    let scene: AnyMap | null = null;
    let durationMs = 60000;
    const voiceCount = 0;
    const rp = String(meta.resPath);
    if (rp && (rp.includes('.json') || rp.includes('jsons/'))) {
      try {
        scene = await fetchSceneJsonByItem(root, session, rp);
      } catch (e: any) {
        failed++;
        warnings.push(`${id} 剧本拉取失败：${e?.message || String(e)}`);
      }
    } else if (rp) {
      // 直接是 HLS 视频项，无独立 JSON 时间轴
      durationMs = Number(item.duration || 120000) || 120000;
      scene = {
        jsonName: rp,
        syntheticVideo: true,
        timeLine: [{
          index: 0, duration: durationMs, type: 'other1', endTime: durationMs,
          content: { '0': [{ resType: 2, track: 1, loop: true, vol: 0, duration: durationMs, resDatas: { jp: { path: rp.replace(/^khe\/mg\//, '').split('/').slice(0, -1).join('/'), resName: rp.split('/').pop(), duration: durationMs, textData: {} } } }] }
        }]
      };
      if (meta.bgImg) {
        scene.timeLine[0].content['0'].push({ resType: 3, track: 1, loop: true, vol: 0, duration: 0, resDatas: { jp: { path: String(meta.bgImg).replace(/^khe\/mg\//, '').split('/').slice(0, -1).join('/'), resName: String(meta.bgImg).split('/').pop(), textData: {} } } });
      }
    }
    if (scene) {
      if (Array.isArray(scene.timeLine)) {
        let acc = 0;
        for (const b of scene.timeLine) acc += Number(b?.duration || 0) || 0;
        if (acc > 0) durationMs = acc;
      }
      const entry: SeedHStory = { id, kind: 'h-scene', heroId, itemId, meta, scene, durationMs, voiceCount };
      liveById.set(id, entry);
      writeHStoryFile(root, entry);
      addedIds.push(id);
      if (charInfo) addedChars.add(charInfo.id);
      if (!knownHIds.has(id)) newStories++;
    }
    done++;
    cb({ phase: 'scripts', targets: freshItems.length, checked: done, added: addedIds.length, failed });
  });

  writeLiveStories(root, { chatStories: live.chatStories, hStories: [...liveById.values()] });
  return { added: addedChars.size + (addedIds.length && !addedChars.size ? addedIds.length : 0), newStories, addedIds, warnings, failed };
}
