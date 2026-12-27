import fs from 'node:fs';
import path from 'node:path';
import { readAssetMaps, resolveMedia, safeName } from './media.ts';
import { ensureBundle, mapPool, readJson, writeJson } from './source.ts';
import type { CharacterInfo } from './types.ts';
import { runWorker } from './unity.ts';
import { syncCatalog } from './catalog.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state', 'agentx-status.json');
}

interface StoryEntryLite {
  id: string;
  character: string;
  characters?: string[];
  file: string;
}

interface IndexShape {
  characters: CharacterInfo[];
  stories: StoryEntryLite[];
}

interface Task {
  label: string;
  phase: string;
  weight: number;
  run: () => Promise<void>;
}

function normAudioKey(s: string): string {
  return s.toLowerCase().replace(/-/g, '_').replace(/0+(\d+)/g, '$1');
}

export async function collect(
  root: string,
  options: { roles: string[]; scope: string },
): Promise<{ state: string; saved: number; failed: number; errors: string[] }> {
  const scope = options.scope;
  const indexPath = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexPath) || !fs.existsSync(path.join(root, 'metadata', 'ax-asset-maps.json'))) {
    await syncCatalog(root, undefined, { force: false });
  }
  const index = readJson<IndexShape>(indexPath, { characters: [], stories: [] });
  const maps = readAssetMaps(root);
  const allChars = index.characters.filter(c => c.id !== 'main');
  const targets = options.roles.includes('main') ? allChars : allChars.filter(c => options.roles.includes(c.id));

  const doPortraits = scope === 'all' || scope === 'portraits' || scope === 'ui';
  const doMotions = scope === 'all' || scope === 'motions';
  const doCg = scope === 'all' || scope === 'cg' || scope === 'motions';
  const doVoices = scope === 'all' || scope === 'voices';
  const doStories = scope === 'all' || scope === 'stories' || scope === 'story-ui' || scope === 'catalog';

  const tasks: Task[] = [];
  for (const ch of targets) {
    const scopeDone: string[] = [];
    if (doPortraits) {
      tasks.push({
        label: `${ch.id}:icon`, phase: 'portraits', weight: 1,
        run: async () => {
          const r = await resolveMedia(root, 'icon', ch.id);
          if (typeof r.file === 'string') ch.icon = r.file;
        },
      });
      tasks.push({
        label: `${ch.id}:spine`, phase: 'portraits', weight: 1,
        run: async () => { await resolveMedia(root, 'spine', ch.id); },
      });
      scopeDone.push('portraits');
    }
    if (doMotions) {
      const vids = new Set<string>();
      for (const m of ch.motions || []) {
        const vk = (m as { videoKey?: string }).videoKey;
        if (vk) vids.add(vk);
      }
      // Also include HCG loop/end videos from stories belonging to this character (3xxx bond scenes rarely have them; 4xxx have HCG1/2).
      for (const vk of Object.keys(maps.video)) {
        if (vk.toLowerCase().startsWith(`${ch.id.toLowerCase()}_`) && /_HCG\d+_(loop|end)$/i.test(vk)) vids.add(vk);
      }
      for (const vk of Array.from(vids).sort()) {
        tasks.push({
          label: `${ch.id}:video:${vk}`, phase: 'motions', weight: 1,
          run: async () => { await resolveMedia(root, 'video', vk); },
        });
      }
      scopeDone.push('motions');
    }
    if (doCg) {
      for (const item of ch.cg || []) {
        const ik = item.key || item.id.replace(/^cg-/, '');
        tasks.push({
          label: `${ch.id}:cg:${ik}`, phase: 'cg', weight: 1,
          run: async () => {
            const r = await resolveMedia(root, 'image', ik);
            if (typeof r.file === 'string') item.file = r.file;
          },
        });
      }
      scopeDone.push('cg');
    }
    if (doVoices) {
      const vkeys = (ch.voiceKeys && ch.voiceKeys.length)
        ? ch.voiceKeys
        : Object.keys(maps.vo).filter(k => k.startsWith(`${ch.id}_`));
      // Group by voice bundle to batch extraction (1 download per bundle instead of per clip).
      const byB = new Map<string, string[]>();
      for (const vk of vkeys) {
        const t = maps.vo[vk];
        if (!t) continue;
        if (!byB.has(t[0])) byB.set(t[0], []);
        byB.get(t[0])!.push(vk);
      }
      for (const [bundle, keys] of byB) {
        tasks.push({
          label: `${ch.id}:vo:${bundle}(${keys.length})`, phase: 'voices', weight: keys.length,
          run: async () => {
            const ab = await ensureBundle(root, bundle);
            const tmpDir = path.join(root, 'cache', 'vo-extract', safeName(bundle));
            const names = keys.map(k => maps.vo[k]?.[1] || k);
            const res = await runWorker<{ clips: Array<{ name: string; file: string; ext: string }> }>({
              cmd: 'audio', ab, outDir: tmpDir, extractAll: false, names,
            });
            const clips = res.clips || [];
            const outDir = path.join(root, 'library', 'media', 'voice');
            fs.mkdirSync(outDir, { recursive: true });
            const matchedTargets = new Set<string>();
            for (const k of keys) {
              const wantedAsset = maps.vo[k]?.[1] || k;
              const clip = clips.find(c => c.name === wantedAsset)
                || clips.find(c => c.name.toLowerCase() === wantedAsset.toLowerCase())
                || clips.find(c => normAudioKey(c.name) === normAudioKey(wantedAsset));
              if (!clip) continue;
              const targetName = `${safeName(k)}${clip.ext}`;
              const target = path.join(outDir, targetName);
              const produced = path.join(tmpDir, clip.file);
              if (fs.existsSync(produced)) {
                fs.copyFileSync(produced, target);
                matchedTargets.add(targetName);
              }
            }
            for (const c of clips) {
              const p = path.join(tmpDir, c.file);
              if (!matchedTargets.has(c.file)) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
            }
          },
        });
      }
      scopeDone.push('voices');
    }
    if (doStories) {
      // BGM prefetch once per job (deduped below).
      const sMetas = (index.stories || []).filter(s => s.character === ch.id || (s.characters || []).includes(ch.id));
      const bgKeys = new Set<string>();
      for (const sm of sMetas) {
        const doc = readJson<{ steps?: Array<{ bg?: string }> } | null>(path.join(root, 'library', sm.file), null);
        for (const st of doc?.steps || []) if (st.bg) bgKeys.add(st.bg);
      }
      for (const bk of Array.from(bgKeys)) {
        tasks.push({
          label: `${ch.id}:bg:${bk}`, phase: 'scripts', weight: 1,
          run: async () => { await resolveMedia(root, 'image', bk); },
        });
      }
      scopeDone.push('stories');
    }
    for (const sc of scopeDone) {
      ch.collectedScopes = { ...(ch.collectedScopes || {}), [sc]: true };
    }
  }

  if (doStories || scope === 'all') {
    for (const bk of Object.keys(maps.bgm)) {
      tasks.push({
        label: `bgm:${bk}`, phase: 'scripts', weight: 1,
        run: async () => { await resolveMedia(root, 'bgm', bk); },
      });
    }
  }

  const state: Record<string, unknown> = {
    state: 'running',
    scope,
    phase: tasks[0]?.phase || 'indexing',
    roles: targets.map(c => c.id),
    targets: tasks.reduce((s, t) => s + t.weight, 0),
    checked: 0,
    saved: 0,
    skipped: 0,
    failed: 0,
    errors: [] as Array<{ item: string; error: string }>,
    started: new Date().toISOString(),
    pid: process.pid,
  };
  let lastSave = 0;
  const save = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSave < 300) return;
    lastSave = now;
    writeJson(statusPath(root), state);
  };
  save(true);

  const errors = state.errors as Array<{ item: string; error: string }>;
  let saved = 0;
  let failed = 0;
  let doneWeight = 0;
  let curPhase = '';

  // Group tasks by phase so UI shows a meaningful sequential phase label.
  const phaseOrder = ['portraits', 'motions', 'cg', 'voices', 'scripts'];
  const orderedTasks: Task[] = [];
  for (const p of phaseOrder) for (const t of tasks) if (t.phase === p) orderedTasks.push(t);
  for (const t of tasks) if (!phaseOrder.includes(t.phase)) orderedTasks.push(t);

  await mapPool(orderedTasks, 4, async task => {
    if (task.phase !== curPhase) curPhase = task.phase;
    state.phase = curPhase;
    try {
      await task.run();
      saved += task.weight;
      state.saved = saved;
    } catch (e) {
      failed += 1;
      state.failed = failed;
      if (errors.length < 60) errors.push({ item: task.label, error: e instanceof Error ? e.message : String(e) });
    }
    doneWeight += task.weight;
    state.checked = doneWeight;
    save();
  });

  // Recompute collected flags based on scopes present on disk/state.
  for (const ch of targets) {
    const cs = ch.collectedScopes || {};
    ch.collected = !!(cs.portraits && cs.motions && cs.voices);
  }
  writeJson(indexPath, index);

  let finalState = 'failed';
  if (failed === 0) finalState = 'ready';
  else if (saved > 0) finalState = 'partial';
  const finished = {
    ...state,
    state: finalState,
    saved,
    failed,
    finished: new Date().toISOString(),
  };
  writeJson(statusPath(root), finished);
  return { state: finalState, saved, failed, errors: errors.map(e => `${e.item}: ${e.error}`) };
}
