import fs from 'node:fs';
import path from 'node:path';
import { ensureBundle, readJson, runWorker, writeJson } from './source.ts';
import { copyViewerMetadata, resolveMedia, safeName } from './media.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state', 'zonenova-status.json');
}

async function mapPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) break;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

interface CharacterEntry {
  id: string;
  icon?: string;
  cgIndices?: number[];
  portraits?: Array<{ phase: string; model?: string }>;
  voices?: Array<{ id: string; label: string; file?: string; tag?: string }>;
  collected?: boolean;
  collectedScopes?: Record<string, boolean>;
}

const VOICE_LABELS: Record<string, string> = {
  happy: '高兴', sad: '悲伤', angry: '生气', doubt: '疑惑', surprise: '惊讶', sorry: '抱歉',
  skill: '技能', hurt: '受击', player_nickname: '呼唤队长', slow_moan: '喘息（缓）', fast_moan: '喘息（急）', climax: '高潮',
};

function voiceLabel(key: string, cid: number): string {
  const suffix = key.startsWith(`${cid}_voice_`) ? key.slice(String(cid).length + 7) : key;
  return VOICE_LABELS[suffix] ? `${key}（${VOICE_LABELS[suffix]}）` : key;
}

export async function collect(
  root: string,
  options: { roles: string[]; scope: string },
): Promise<{ state: string; saved: number; failed: number; errors: string[] }> {
  const { roles, scope } = options;
  const indexPath = path.join(root, 'library', 'index.json');
  const index = readJson<{ characters: CharacterEntry[] }>(indexPath, { characters: [] });
  if (!index.characters.length) throw new Error('角色索引尚未生成，请先同步目录。');

  const isMain = roles.includes('main');
  const targets = isMain
    ? index.characters.filter(c => c.id !== 'main')
    : index.characters.filter(c => roles.includes(c.id) && c.id !== 'main');

  const phases: string[] = [];
  if (scope === 'all' || scope === 'portraits') phases.push('portraits');
  if (scope === 'all' || scope === 'motions' || scope === 'cg') phases.push('motions');
  if (scope === 'all' || scope === 'voices') phases.push('voices');
  if (scope === 'all' || scope === 'stories') phases.push('stories');

  let totalTargets = 0;
  for (const ch of targets) {
    if (phases.includes('portraits')) totalTargets += 2;
    if (phases.includes('motions')) totalTargets += Math.max(1, (ch.cgIndices || []).length);
    if (phases.includes('voices')) totalTargets += 1;
    if (phases.includes('stories')) totalTargets += 1;
  }

  const state = {
    state: 'running',
    phase: phases[0] || 'all',
    scope,
    roles,
    targets: totalTargets,
    checked: 0,
    saved: 0,
    skipped: 0,
    failed: 0,
    errors: [] as Array<{ item: string; error: string }>,
    started: new Date().toISOString(),
    pid: process.pid,
  };
  let lastSave = 0;
  const saveState = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSave < 400) return;
    lastSave = now;
    writeJson(statusPath(root), state);
  };
  saveState(true);

  const noteError = (label: string, error: unknown) => {
    state.failed++;
    if (state.errors.length < 50) state.errors.push({ item: label, error: error instanceof Error ? error.message : String(error) });
  };

  for (const ch of targets) {
    const cid = Number(ch.id);
    for (const phase of phases) {
      state.phase = phase;
      saveState(true);
      if (phase === 'portraits') {
        try {
          const r = await resolveMedia(root, 'icon', `CharIcon_${ch.id}`);
          if (r.kind === 'file') ch.icon = r.file;
          state.saved++;
        } catch (e) { noteError(`${ch.id}:icon`, e); }
        state.checked++;
        try {
          await resolveMedia(root, 'portrait', ch.id);
          state.saved++;
        } catch (e) { noteError(`${ch.id}:portrait`, e); }
        state.checked++;
      } else if (phase === 'motions') {
        const list = (ch.cgIndices && ch.cgIndices.length) ? ch.cgIndices : [];
        if (!list.length) {
          state.skipped++;
          state.checked++;
        }
        await mapPool(list, 2, async cgi => {
          try {
            await resolveMedia(root, 'cg', `${cid}:${cgi}`);
            state.saved++;
          } catch (e) { noteError(`${ch.id}:cg:${cgi}`, e); }
          state.checked++;
          saveState();
        });
      } else if (phase === 'voices') {
        try {
          const voDir = path.join(root, 'library', 'media', 'voice');
          fs.mkdirSync(voDir, { recursive: true });
          const ab = await ensureBundle(root, `avgres/vo/${ch.id}`);
          const r = await runWorker<{ clips: Array<{ name: string; file: string }> }>({
            cmd: 'audio', ab, outDir: voDir, names: [], prefix: `${ch.id}_`, extractAll: false,
          });
          ch.voices = (r.clips || []).map(c => ({ id: c.name, label: voiceLabel(c.name, cid), tag: c.name, file: `media/voice/${safeName(c.name)}.m4a` }));
          state.saved += r.clips.length;
        } catch (e) { noteError(`${ch.id}:voices`, e); }
        state.checked++;
      } else if (phase === 'stories') {
        // Story JSONs are prebuilt in library/stories.
        state.saved++;
        state.checked++;
      }
      if (!ch.collectedScopes) ch.collectedScopes = {};
      ch.collectedScopes[phase] = true;
      saveState(true);
    }
    ch.collected = ['portraits', 'motions', 'voices'].every(p => Boolean(ch.collectedScopes && ch.collectedScopes[p]));
  }

  if (isMain) {
    const mainChar = index.characters.find(c => c.id === 'main');
    if (mainChar) mainChar.collected = true;
  }
  copyViewerMetadata(root);
  writeJson(indexPath, index);
  const finalState = state.failed > 0 && state.saved === 0 ? 'failed' : 'ready';
  writeJson(statusPath(root), { ...state, state: finalState, finished: new Date().toISOString() });
  return { state: finalState, saved: state.saved, failed: state.failed, errors: state.errors.map(e => `${e.item}: ${e.error}`) };
}
