import fs from 'node:fs';
import path from 'node:path';
import { libraryDir, statusPath, mapsPath } from './config.ts';
import { readJson, writeJsonAtomic, mapLimit } from './source.ts';
import { resolveModelMedia, resolveImageMedia, resolveAudioMedia, resolveIcons, ICON_ATLAS_STEMS } from './media.ts';
import { getAssetIndex } from './asset-index.ts';
import { syncCatalogToDisk, type LibraryIndex } from './catalog.ts';

const VALID_SCOPES = new Set(['all', 'portraits', 'cg', 'motions', 'voices', 'stories', 'ui', 'story-ui', 'catalog']);

export function canonicalId(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (s.toLowerCase() === 'all' || s === '*') return 'all';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(s)) return null;
  return s;
}

export function collectionScope(raw: unknown): string {
  const s = String(raw || 'all').trim().toLowerCase();
  if (s === 'ui') return 'all';
  if (s === 'story-ui') return 'stories';
  return VALID_SCOPES.has(s) ? s : 'all';
}

export function readLibrary(root: string): LibraryIndex | null {
  return readJson<LibraryIndex | null>(path.join(libraryDir(root), 'index.json'), null);
}

function writeLibrary(root: string, lib: LibraryIndex): void {
  writeJsonAtomic(path.join(libraryDir(root), 'index.json'), lib);
}

function isStoryCharacter(c: { id: string; portraits: unknown[]; voices: unknown[] }): boolean {
  return c.id === 'main' || c.id === 'extra';
}

export async function collect(root: string, opts: { roles: string[]; scope: string }): Promise<Record<string, unknown>> {
  const scope = collectionScope(opts.scope);
  const lib = readLibrary(root);
  if (!lib || !lib.characters.length) {
    await syncCatalogToDisk(root);
  }
  const library = readLibrary(root) || lib!;
  let targetIds: string[];
  if (opts.roles.includes('all') || scope === 'catalog') {
    targetIds = library.characters.filter(c => !isStoryCharacter(c)).map(c => c.id);
  } else {
    targetIds = opts.roles.filter(id => library.characters.some(c => c.id === id));
  }
  const targets = library.characters.filter(c => targetIds.includes(c.id));

  const doIcons = scope === 'all' || scope === 'portraits';
  const doPortraitImgs = scope === 'all' || scope === 'portraits';
  const doPortraitModels = scope === 'portraits';
  const doMotions = scope === 'all' || scope === 'motions';
  const doCg = scope === 'all' || scope === 'cg' || scope === 'portraits';
  const doVoices = scope === 'all' || scope === 'voices';

  let failed = 0, saved = 0;
  const errors: Array<{ error: string }> = [];
  const pushErr = (e: unknown) => {
    failed++;
    if (errors.length < 30) errors.push({ error: e instanceof Error ? e.message : String(e) });
  };

  const saveProgress = (checked: number, total: number, phase: string, extra: Record<string, unknown> = {}) => {
    const prev = readJson<Record<string, unknown> | null>(statusPath(root), null) || {};
    const p: Record<string, unknown> = {
      state: 'running', phase, roles: targetIds, scope, checked, targets: total,
      saved, failed, errors, updated: new Date().toISOString(),
      pid: process.pid, started: prev.started || new Date().toISOString(),
    };
    if (phase === 'voices') { p.voiceTargets = total; p.voiceChecked = checked; }
    else if (phase === 'portraits') { p.portraitTargets = total; p.portraitChecked = checked; }
    else if (phase === 'cg' || phase === 'motions') { p.mediaTargets = total; p.mediaChecked = checked; }
    Object.assign(p, extra);
    writeJsonAtomic(statusPath(root), p);
  };

  // Icons phase (saves index after updating icon paths)
  if (doIcons) {
    const iconMap = new Map<string, string>();
    const need = new Map<string, string>();
    for (const c of targets) {
      if (!c.icon) continue;
      const outAbs = path.join(libraryDir(root), c.icon);
      if (!fs.existsSync(outAbs)) need.set(c.icon.replace(/^media\/icons\//, '').replace(/\.png$/, ''), '');
    }
    // Recover icon sprite token from CSV cache if needed
    if (need.size) {
      const langAndTokens = await recoverIconTokens(root, library);
      for (const [key, token] of langAndTokens) if (need.has(key)) iconMap.set(key, token);
    }
    const iconBundles = ICON_ATLAS_STEMS.map(st => getAssetIndex(root).getBundle(st)?.urlFile).filter((u): u is string => Boolean(u));
    if (iconMap.size && iconBundles.length) {
      saveProgress(0, iconMap.size, 'icons');
      const entries = [...iconMap.entries()];
      const batches: Array<Array<[string, string]>> = [];
      for (let i = 0; i < entries.length; i += 60) batches.push(entries.slice(i, i + 60));
      let done = 0;
      await mapLimit(batches, 3, async batch => {
        try {
          const res = await resolveIcons(root, batch.map(([key, token]) => ({ key, token })), iconBundles) as { count?: number };
          saved += Number(res.count || 0);
        } catch (e) { pushErr(e); }
        done += batch.length;
        saveProgress(done, iconMap.size, 'icons');
      });
    }
  }

  // Static images: portraits and cg with u token
  const staticJobs = new Map<string, { u: string; preferH: boolean; file: string }>();
  if (doPortraitImgs || doCg) {
    for (const c of targets) {
      if (doPortraitImgs) {
        for (const p of c.portraits || []) {
          if (p.file && p.u && !fs.existsSync(path.join(libraryDir(root), p.file))) {
            staticJobs.set(p.file, { u: p.u, preferH: Boolean(p.preferH), file: p.file });
          }
        }
      }
      if (doCg || scope === 'portraits') {
        for (const g of c.cg || []) {
          if (g.file && g.u && (scope !== 'portraits' || !g.u.includes('#H')) && !fs.existsSync(path.join(libraryDir(root), g.file))) {
            staticJobs.set(g.file, { u: g.u, preferH: Boolean(g.preferH), file: g.file });
          }
        }
      }
    }
  }
  if (staticJobs.size) {
    const items = [...staticJobs.values()];
    let done = 0;
    saveProgress(0, items.length, 'cg');
    await mapLimit(items, 4, async it => {
      try {
        const r = await resolveImageMedia(root, it.u, it.preferH);
        // Export may adjust suffix if format converted; update references if different.
        if (r.file && r.file !== it.file) {
          for (const c of library.characters) {
            for (const p of c.portraits || []) if (p.file === it.file) p.file = String(r.file);
            for (const g of c.cg || []) if (g.file === it.file) g.file = String(r.file);
          }
          writeLibrary(root, library);
        }
        saved++;
      } catch (e) { pushErr(e); }
      done++;
      if (done % 5 === 0 || done === items.length) saveProgress(done, items.length, 'cg');
    });
  }

  // Portrait models (skeletons referenced by selected targets)
  if (doPortraitModels) {
    const skIds = new Set<string>();
    for (const c of targets) for (const p of c.portraits || []) if (p.model) skIds.add(p.model);
    const sks = (library.skeletons || []).filter(s => skIds.has(s.id));
    let done = 0;
    saveProgress(0, sks.length, 'portraits');
    await mapLimit(sks, 2, async s => {
      try {
        const r = await resolveModelMedia(root, s.u);
        if (Array.isArray(r.animations) && r.animations.length) s.animations = r.animations as string[];
        const layers = (s as { layers?: Array<{ u: string }> }).layers || [];
        for (const layer of layers) {
          if (layer.u === s.u) continue;
          try { await resolveModelMedia(root, layer.u); } catch { /* secondary layer optional */ }
        }
        saved++;
      } catch (e) { pushErr(e); }
      done++;
      if (done % 3 === 0 || done === sks.length) { writeLibrary(root, library); saveProgress(done, sks.length, 'portraits'); }
    });
    writeLibrary(root, library);
  }

  // R18 dynamic models for selected targets
  if (doMotions) {
    const mItems = targets.flatMap(c => c.motions || []);
    let done = 0;
    saveProgress(0, mItems.length, 'motions');
    await mapLimit(mItems, 2, async m => {
      try {
        const r = await resolveModelMedia(root, m.u);
        if (Array.isArray(r.animations) && r.animations.length) {
          m.animations = r.animations as string[];
          if (!m.animations.includes(m.defaultAnimation)) {
            m.defaultAnimation = m.animations.includes('idle') ? 'idle' : m.animations[0];
          }
        }
        for (const layer of m.layers || []) {
          if (layer.u === m.u) continue;
          try { await resolveModelMedia(root, layer.u); } catch { /* secondary layer optional */ }
        }
        saved++;
      } catch (e) { pushErr(e); }
      done++;
      if (done % 3 === 0 || done === mItems.length) { writeLibrary(root, library); saveProgress(done, mItems.length, 'motions'); }
    });
    writeLibrary(root, library);
  }

  // Voices for selected targets
  if (doVoices) {
    const vItems = targets.flatMap(c => c.voices || []);
    let done = 0;
    saveProgress(0, vItems.length, 'voices');
    await mapLimit(vItems, 4, async v => {
      try {
        const r = await resolveAudioMedia(root, v.u);
        if (r.file) v.file = String(r.file);
        saved++;
      } catch (e) { pushErr(e); }
      done++;
      if (done % 10 === 0 || done === vItems.length) { writeLibrary(root, library); saveProgress(done, vItems.length, 'voices'); }
    });
    for (const c of targets) if (c.voices?.length) c.voiceAvailable = true;
    writeLibrary(root, library);
  }

  if (scope === 'stories') {
    // Ensure stories files are written (they are built into seed / catalog sync)
    saveProgress(library.stories.length, library.stories.length, 'scripts');
  }
  writeJsonAtomic(mapsPath(root), readJson(mapsPath(root), { version: 1 }));
  let finalState = 'partial';
  if (failed === 0) finalState = 'ready';
  else if (saved === 0) finalState = 'failed';
  return { state: finalState, saved, failed, errors, finished: new Date().toISOString() };
}

async function recoverIconTokens(root: string, library: LibraryIndex): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const langFile = path.join(root, 'cache', 'csvs', 'card_data.csv');
  if (!fs.existsSync(langFile)) return out;
  const { parseCsv } = await import('./csv.ts');
  const { iconFileStem } = await import('./catalog.ts');
  const rows = parseCsv(fs.readFileSync(langFile, 'utf8'));
  const byIcon = new Map<string, string>();
  for (const r of rows) {
    const tok = String(r.card_icon_DMM || r.card_icon || '').trim();
    if (tok) byIcon.set(iconFileStem(tok), tok);
  }
  for (const c of library.characters) {
    if (!c.icon) continue;
    const key = c.icon.replace(/^media\/icons\//, '').replace(/\.png$/, '');
    const tok = byIcon.get(key);
    if (tok) out.set(key, tok);
  }
  return out;
}

let ensureStaticPromise: Promise<void> | null = null;

/** Background warm-up of icons and static CG/portrait stills so static <img> URLs resolve without manual download. */
export function ensureStaticMedia(root: string): Promise<void> {
  if (ensureStaticPromise) return ensureStaticPromise;
  ensureStaticPromise = (async () => {
    const lib = readLibrary(root);
    if (!lib) return;
    // Icons first (safe to run concurrently with collect: writes only media/icons/*.png)
    const missingIcons = lib.characters.filter(c => c.icon && !fs.existsSync(path.join(libraryDir(root), c.icon)));
    const iconBundles = ICON_ATLAS_STEMS.map(st => getAssetIndex(root).getBundle(st)?.urlFile).filter((u): u is string => Boolean(u));
    if (missingIcons.length && iconBundles.length) {
      const tokens = await recoverIconTokens(root, lib);
      const items: Array<{ key: string; token: string }> = [];
      for (const c of missingIcons) {
        const key = c.icon!.replace(/^media\/icons\//, '').replace(/\.png$/, '');
        const tok = tokens.get(key);
        if (tok) items.push({ key, token: tok });
      }
      if (items.length) {
        try { await resolveIcons(root, items, iconBundles); } catch { /* individual icons handled by collect */ }
      }
    }
  })().catch(() => {}).finally(() => { ensureStaticPromise = null; });
  return ensureStaticPromise;
}

