import fs from 'node:fs';
import path from 'node:path';
import { ICON_BUNDLE, SFX_MEDIA_BUNDLE, VOICE_BUNDLE } from './config.ts';
import { readLibrary, syncCatalogToDisk } from './catalog.ts';
import { getSource } from './media.ts';
import { runUnity } from './unity.ts';

const VALID_SCOPES = new Set(['all', 'portraits', 'motions', 'cg', 'voices', 'stories', 'ui', 'story-ui', 'catalog']);

export function canonicalId(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (s.toLowerCase() === 'all' || s === '*') return 'all';
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(s)) return null;
  return s;
}

export function collectionScope(raw: unknown): string {
  const s = String(raw || 'all').trim().toLowerCase();
  if (s === 'ui') return 'all';
  if (s === 'story-ui') return 'stories';
  return VALID_SCOPES.has(s) ? s : 'all';
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<unknown>): Promise<PromiseSettledResult<unknown>[]> {
  const out: PromiseSettledResult<unknown>[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { status: 'fulfilled', value: await fn(items[i], i) }; }
      catch (reason) { out[i] = { status: 'rejected', reason }; }
    }
  });
  await Promise.all(workers);
  return out;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 一次性解出整个音频包的所有 AudioClip，避免逐 clip 重复加载 30MB bundle。 */
async function exportWholeAudioBundle(root: string, stem: string): Promise<void> {
  const source = getSource(root);
  const bundle = await source.ensureBundle(stem);
  const outDir = path.join(root, 'library', 'media', 'audio');
  fs.mkdirSync(outDir, { recursive: true });
  await runUnity(root, { op: 'audio', bundle, names: [], outDir });
}

async function exportIconsBatch(root: string, iconIds: string[]): Promise<number> {
  const source = getSource(root);
  const maps = await source.ensureMaps();
  if (!maps.bundles[ICON_BUNDLE]) return 0;
  const allNames = iconIds.filter(id => maps.assetBundle[`Assets/GameMain/UIAtlas/Icon/Character/${id}.png`]);
  const outDir = path.join(root, 'library', 'media', 'image');
  const names = allNames.filter(n => {
    const p = path.join(outDir, `icon_${n}.png`);
    return !fs.existsSync(p) || fs.statSync(p).size === 0;
  });
  if (!names.length) return allNames.length;
  const bundle = await source.ensureBundle(ICON_BUNDLE);
  fs.mkdirSync(outDir, { recursive: true });
  const outNames: Record<string, string> = {};
  for (const n of names) outNames[n] = `icon_${n}`;
  await runUnity(root, { op: 'image', bundle, names, outDir, outNames });
  return names.length;
}

export async function ensureStaticMedia(root: string): Promise<void> {
  const lib = readLibrary(root);
  const ids = new Set<string>();
  if (lib) {
    for (const c of lib.characters) {
      const m = /^icon:(\d+)$/.exec(decodeURIComponent(c.icon || ''));
      if (m) ids.add(m[1]);
      for (const p of c.portraits) {
        const fid = p.phase.replace(/^p/, '');
        if (/^\d+$/.test(fid)) ids.add(fid);
      }
    }
  }
  if (!ids.size) {
    const source = getSource(root);
    try {
      await source.loadManifest(false);
      for (const k of Object.keys((await source.ensureMaps()).assetBundle)) {
        const m = /\/Icon\/Character\/(\d+)\.png$/.exec(k);
        if (m) ids.add(m[1]);
      }
    } catch { return; }
  }
  try { await exportIconsBatch(root, [...ids]); } catch { /* 后台预热失败不影响懒加载 */ }
  if (lib) {
    const tokens = new Set<string>();
    for (const c of lib.characters) {
      const last = String(c.icon || '').split('/').pop() || '';
      try { const u = decodeURIComponent(last); if (u) tokens.add(u); } catch { /* ignore */ }
    }
    for (const u of tokens) {
      try { await getSource(root).resolveImage(u); } catch { /* 单个头像失败不影响整体 */ }
    }
  }
}

export async function collect(
  root: string,
  opts: { roles: string[]; scope: string },
  onProgress?: (patch: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const scope = collectionScope(opts.scope);
  let lib = readLibrary(root);
  if (!lib || !lib.characters.length) {
    await syncCatalogToDisk(root);
    lib = readLibrary(root);
  }
  const library = lib!;
  const source = getSource(root);
  await source.loadManifest(false);
  await source.ensureMaps();

  const targets = (opts.roles.includes('all') ? library.characters : library.characters.filter(c => opts.roles.includes(c.id)))
    .filter(c => Boolean(c));

  const doAll = scope === 'all';
  const doPortraits = doAll || scope === 'portraits';
  const doMotions = doAll || scope === 'motions';
  const doCg = doAll || scope === 'cg';
  const doVoices = doAll || scope === 'voices';
  const doStories = doAll || scope === 'stories';

  let saved = 0;
  let failed = 0;
  const errors: Array<{ error: string }> = [];
  const report = (message: string) => onProgress?.({ message, saved, failed });

  // 1. 角色头像批量预热
  try {
    const iconIds = targets.map(c => String(c.portraits[0]?.phase || '').replace(/^p/, '') || `${c.id}1`).filter(Boolean);
    await exportIconsBatch(root, iconIds);
  } catch (e) { errors.push({ error: `头像批量导出失败：${errorText(e)}` }); }

  // 2. 立绘 Spine
  if (doPortraits) {
    const spineU = new Set<string>();
    for (const c of targets) {
      for (const p of c.portraits) {
        const sk = library.skeletons.find(s => s.id === p.model);
        if (sk?.u) spineU.add(sk.u);
      }
    }
    const list = [...spineU];
    report(`准备下载 ${list.length} 组立绘 Spine…`);
    const res = await mapLimit(list, 4, async (u, i) => {
      await source.resolveSpine(u);
      saved++;
      report(`立绘 Spine ${i + 1}/${list.length}`);
      return true;
    });
    for (const r of res) if (r.status === 'rejected') { failed++; errors.push({ error: errorText(r.reason) }); }
  }

  // 3. 动态 CG Spine
  if (doMotions) {
    const spineU = [...new Set(targets.flatMap(c => c.motions.map(m => m.u)).filter(Boolean))];
    report(`准备下载 ${spineU.length} 组动态 CG…`);
    const res = await mapLimit(spineU, 4, async (u) => {
      await source.resolveSpine(u);
      saved++;
      report(`动态 CG 进度 ${saved}`);
      return true;
    });
    for (const r of res) if (r.status === 'rejected') { failed++; errors.push({ error: errorText(r.reason) }); }
  }

  // 4. 静态 CG（好感大图）
  if (doCg) {
    const imgs = [...new Set(targets.flatMap(c => c.cg.map(x => x.u)).filter(Boolean))];
    report(`准备下载 ${imgs.length} 张静态 CG…`);
    const res = await mapLimit(imgs, 4, async (u) => {
      await source.resolveImage(u);
      saved++;
      return true;
    });
    for (const r of res) if (r.status === 'rejected') { failed++; errors.push({ error: errorText(r.reason) }); }
  }

  // 5. 语音 / BGM / SE 音频
  if (doVoices) {
    try {
      report('正在下载并整包解出角色语音…');
      await exportWholeAudioBundle(root, VOICE_BUNDLE);
      saved += library.characters.reduce((n, c) => n + c.voices.length, 0);
    } catch (e) { failed++; errors.push({ error: errorText(e) }); }
    // BGM AVG001..AVG008 与常用全局 BGM
    const bgmIds = ['AVG001', 'AVG002', 'AVG003', 'AVG004', 'AVG005', 'AVG006', 'AVG007', 'AVG008', 'GameBgm', 'GameBgm01'];
    const bres = await mapLimit(bgmIds, 4, u => source.resolveAudio(u));
    for (const r of bres) { if (r.status === 'fulfilled') saved++; else { failed++; errors.push({ error: errorText(r.reason) }); } }
  }

  if (doStories) {
    // 预拉剧情用到的背景图、Spine CG、环境音与音效（不含已单独处理的角色立绘）
    report('正在整理剧情背景与音频资源…');
    try {
      await source.ensureTables();
    } catch (e) { errors.push({ error: `数据表读取失败：${errorText(e)}` }); }

    const bgU = new Set<string>();
    const cgSpineU = new Set<string>();
    const cgImgU = new Set<string>();
    const bgmU = new Set<string>();
    let hasEnvOrSe = false;

    const storyIds = new Set(targets.flatMap(c => c.stories));
    const wantedStories = storyIds.size ? library.stories.filter(s => storyIds.has(s.id)) : library.stories;
    for (const meta of wantedStories) {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', meta.file), 'utf8')) as { steps?: Array<Record<string, unknown>> };
        for (const st of doc.steps || []) {
          if (typeof st.bg === 'string' && st.bg.startsWith('avgbg:')) bgU.add(st.bg);
          const cg = st.cg as { kind?: string; u?: string } | null;
          if (cg?.u) {
            if (cg.kind === 'spine') cgSpineU.add(cg.u);
            else cgImgU.add(cg.u);
          }
          if (typeof st.bgm === 'string' && st.bgm) bgmU.add(st.bgm);
          if ((typeof st.sound === 'string' && st.sound) || (Array.isArray(st.se) && st.se.length)) hasEnvOrSe = true;
        }
      } catch { /* 忽略单篇读取失败 */ }
    }

    await mapLimit([...bgU], 4, async u => { await source.resolveImage(u); saved++; });
    await mapLimit([...cgImgU], 4, async u => { await source.resolveImage(u); saved++; });
    await mapLimit([...cgSpineU], 4, async u => { await source.resolveSpine(u); saved++; });
    await mapLimit([...bgmU].filter(u => !doVoices || (u !== 'GameBgm' && u !== 'GameBgm01')), 4, async u => { await source.resolveAudio(u); saved++; });
    const seDir = path.join(root, 'library', 'media', 'audio');
    const hasSe = fs.existsSync(path.join(seDir, 'Sound01.m4a'));
    if (hasEnvOrSe && !hasSe) {
      try { await exportWholeAudioBundle(root, SFX_MEDIA_BUNDLE); saved++; }
      catch (e) { failed++; errors.push({ error: errorText(e) }); }
    }
    report('剧情资源预下载完成');
  }

  let state = 'ready';
  if (failed > 0) state = saved > 0 ? 'partial' : 'failed';
  return { state, scope, saved, failed, errors: errors.slice(0, 30), finished: new Date().toISOString() };
}
