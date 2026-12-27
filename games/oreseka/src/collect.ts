import fs from 'node:fs';
import path from 'node:path';
import { statusPath } from './config.ts';
import { readMaps, resolveMedia } from './media.ts';
import { collectionScope, ensureStaticMedia } from './catalog.ts';
import { ensureBundle, readJson, writeJsonAtomic } from './source.ts';
import { runWorker } from './unity.ts';

interface CharacterEntry {
  id: string;
  portraits?: Array<{ phase: string; model?: string; file?: string }>;
  voices?: Array<{ id: string; label: string; group?: string; tag?: string; file: string }>;
  collected?: boolean;
  collectedScopes?: Record<string, boolean>;
  [key: string]: unknown;
}

async function mapPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const list = items;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length || 1)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= list.length) break;
      await fn(list[i], i);
    }
  }));
}

export async function collect(
  root: string,
  options: { roles: string[]; scope: string },
): Promise<{ state: string; saved: number; failed: number; errors: Array<{ item: string; error: string }> }> {
  const scope = collectionScope(options.scope);
  const roles = options.roles;
  const indexPath = path.join(root, 'library', 'index.json');
  const index = readJson<{ characters: CharacterEntry[]; stories?: Array<Record<string, unknown>> }>(indexPath, { characters: [] });
  if (!index.characters.length) throw new Error('角色索引尚未生成，请先同步目录。');

  const maps = readMaps(root);
  const isMain = roles.includes('main');
  const targets = isMain
    ? index.characters.filter(c => c.id !== 'main')
    : index.characters.filter(c => roles.includes(c.id) && c.id !== 'main');

  const phases: string[] = [];
  if (scope === 'all' || scope === 'portraits') phases.push('portraits');
  if (scope === 'all' || scope === 'motions') phases.push('motions');
  if (scope === 'all' || scope === 'cg') phases.push('cg');
  if (scope === 'all' || scope === 'voices') phases.push('voices');
  if (scope === 'all' || scope === 'stories') phases.push('stories');

  const state: Record<string, unknown> & {
    failed: number;
    saved: number;
    checked: number;
    errors: Array<{ item: string; error: string }>;
  } = {
    state: 'running',
    phase: phases[0] || 'all',
    scope,
    roles,
    targets: Math.max(1, targets.length * Math.max(1, phases.length)),
    checked: 0,
    saved: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    started: new Date().toISOString(),
    pid: process.pid,
  };
  let lastSave = 0;
  const saveState = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSave < 300) return;
    lastSave = now;
    writeJsonAtomic(statusPath(root), state);
  };
  saveState(true);

  const noteError = (label: string, error: unknown) => {
    state.failed++;
    if (state.errors.length < 50) state.errors.push({ item: label, error: error instanceof Error ? error.message : String(error) });
  };

  const saveIndex = () => {
    writeJsonAtomic(indexPath, index);
  };

  for (const phase of phases) {
    (state as Record<string, unknown>).phase = phase;
    saveState(true);

    if (phase === 'stories') {
      for (const ch of targets) {
        try {
          const stories = (index.stories || []).filter(s => s.character === ch.id || (ch.id === 'main' && s.category === 'main'));
          let ok = 0;
          for (const s of stories) {
            if (typeof s.file === 'string' && fs.existsSync(path.join(root, 'library', s.file))) ok++;
          }
          ch.collectedScopes = { ...(ch.collectedScopes || {}), stories: true };
          state.saved += ok;
          state.checked++;
        } catch (e) { noteError(`${ch.id}:stories`, e); }
      }
      if (!targets.length) {
        const files = fs.readdirSync(path.join(root, 'library', 'stories')).filter(f => f.endsWith('.json'));
        state.saved += files.length;
        state.checked += 1;
      }
      continue;
    }

    await mapPool(targets, 3, async ch => {
      const mch = maps.characters.find(c => `c${String(c.cnum).padStart(2, '0')}` === ch.id);
      if (!mch) { state.checked++; return; }
      try {
        if (phase === 'portraits') {
          await resolveMedia(root, 'portrait', String(mch.cnum));
          await ensureStaticMedia(root, undefined, { includeVoices: false });
        } else if (phase === 'motions') {
          const poses = Object.keys(mch.r18Bundles).sort();
          if (poses.length) {
            await Promise.all(poses.map(p => resolveMedia(root, 'r18', `${mch.cnum}:${p}`)));
          } else {
            await resolveMedia(root, 'portrait', String(mch.cnum));
          }
        } else if (phase === 'cg') {
          const ab = await ensureBundle(root, maps.cardImageBundle);
          await runWorker({
            cmd: 'image', ab, outDir: path.join(root, 'library', 'media', 'cg'), sprites: [mch.cardSprite],
          }, 120000);
          const ciAb = await ensureBundle(root, maps.charImageBundle);
          await runWorker({
            cmd: 'image', ab: ciAb, outDir: path.join(root, 'library', 'media', 'cg'),
            prefixes: [`thumbnail_c${String(mch.cnum).padStart(2, '0')}_`],
          }, 120000);
        } else if (phase === 'voices') {
          const outDir = path.join(root, 'library', 'media', 'voice', `C${String(mch.cnum).padStart(2, '0')}`);
          const ab = await ensureBundle(root, mch.charVoiceBundle);
          await runWorker({ cmd: 'audio', ab, outDir, extractAll: true }, 120000);
          if (mch.storyVoiceBundle) {
            try {
              const svAb = await ensureBundle(root, mch.storyVoiceBundle);
              const moanDir = path.join(outDir, 'moan');
              const res = await runWorker<{ clips: Array<{ name: string; file: string }> }>({
                cmd: 'audio', ab: svAb, outDir: moanDir, nameContains: ['moan'],
              }, 180000);
              const baseVoices = (ch.voices || []).filter(v => v.group !== 'R18 喘息与情景语音');
              const extra = res.clips.slice(0, 32).map((c, i) => ({
                id: `${ch.id}-moan-${i}-${c.file}`,
                label: `情景喘息语音 ${i + 1}（${c.name}）`,
                group: 'R18 喘息与情景语音',
                tag: 'R18',
                file: `media/voice/C${String(mch.cnum).padStart(2, '0')}/moan/${c.file}`,
              }));
              ch.voices = [...baseVoices, ...extra];
            } catch { /* R18 voice bundle optional */ }
          }
        }
        ch.collectedScopes = { ...(ch.collectedScopes || {}), [phase]: true };
        const required = ['portraits', 'motions', 'cg', 'voices', 'stories'];
        ch.collected = required.every(k => ch.collectedScopes?.[k]);
        state.saved++;
      } catch (e) {
        noteError(`${ch.id}:${phase}`, e);
      }
      state.checked++;
      saveState();
    });
    saveIndex();
    saveState(true);
  }

  let finalState = 'ready';
  if (state.failed > 0) finalState = state.saved > 0 ? 'partial' : 'failed';
  state.state = finalState;
  (state as Record<string, unknown>).finished = new Date().toISOString();
  saveState(true);
  return { state: finalState, saved: state.saved, failed: state.failed, errors: state.errors };
}
