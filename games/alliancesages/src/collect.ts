import path from 'node:path';
import { readJsonFile, writeJsonAtomic, type Source } from './source.ts';
import { spineAtlasRel, spineJsonRel } from '../shared/keys.ts';
import type { CompiledLine } from './story.ts';

export const COLLECT_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'] as const;
export type CollectScope = typeof COLLECT_SCOPES[number];

export function collectionScope(value: unknown): CollectScope {
  const s = String(value || 'all').trim();
  if ((COLLECT_SCOPES as readonly string[]).includes(s)) return s as CollectScope;
  throw new Error(`不支持的下载范围：${s}`);
}

export function statusPath(root: string): string {
  return path.join(root, 'metadata', 'status.json');
}

type Row = Record<string, unknown>;

interface CollectJob {
  state: string;
  phase: string;
  scope: string;
  roles: string[];
  targets: number;
  checked: number;
  [key: string]: unknown;
}

function makeStatusWriter(root: string, initial: CollectJob) {
  const state: CollectJob = { ...initial };
  let lastWrite = 0;
  const flush = (force = true) => {
    const now = Date.now();
    if (!force && now - lastWrite < 250) return;
    lastWrite = now;
    writeJsonAtomic(statusPath(root), state);
  };
  return {
    patch(p: Record<string, unknown>, force = true) {
      Object.assign(state, p);
      if (typeof p.targets === 'number' || typeof p.checked === 'number') {
        state.mediaTargets = Number(state.targets); state.mediaChecked = Number(state.checked);
        state.portraitTargets = Number(state.targets); state.portraitChecked = Number(state.checked);
        state.voiceTargets = Number(state.targets); state.voiceChecked = Number(state.checked);
      }
      flush(force);
    },
    state: () => state,
  };
}

function storyBelongsToCharacter(story: Row, characterId: string): boolean {
  const owner = String(story.character || '');
  if (characterId === 'main') return owner === 'main' || !owner;
  return owner === characterId;
}

/** Collect character assets for scope; persists library/index.json and status.json atomically. */
export async function collectAssets(
  root: string,
  source: Source,
  args: { roles: string[]; scope: CollectScope; initial?: CollectJob },
) {
  const { roles, scope } = args;
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJsonFile<Row | null>(indexFile, null);
  if (!index || !Array.isArray(index.characters)) throw new Error('内容库索引不存在，请先拉取目录。');
  const characters = index.characters as Row[];
  const storiesMeta = (Array.isArray(index.stories) ? index.stories : []) as Row[];
  const skeletons = (Array.isArray(index.skeletons) ? index.skeletons : []) as Row[];
  const targetsChars = characters.filter(c => roles.includes(String(c.id)));
  if (!targetsChars.length) throw new Error(`未找到角色：${roles.join('、')}`);

  const initial: CollectJob = args.initial || {
    state: 'running', phase: scope, scope, roles, targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(),
  };
  const writer = makeStatusWriter(root, initial);
  const saveIndex = () => writeJsonAtomic(indexFile, index);
  let saved = 0, skipped = 0;
  const warnings: Array<{ item: string; error: string }> = [];

  const bump = (isSaved: boolean, label: string, err?: string) => {
    if (isSaved) saved++; else { skipped++; if (warnings.length < 80) warnings.push({ item: label, error: err || '资源未找到' }); }
    writer.patch({ checked: saved + skipped, saved, skipped, warnings, phase: scope }, false);
  };

  const doPortraits = scope === 'portraits' || scope === 'all';
  const doCg = scope === 'cg' || scope === 'all';
  const doMotions = scope === 'motions' || scope === 'all';
  const doVoices = scope === 'voices' || scope === 'all';
  const doStories = scope === 'stories' || scope === 'all';

  // Estimate total task units for progress bar.
  let total = 0;
  for (const ch of targetsChars) {
    const ports = Array.isArray(ch.portraits) ? ch.portraits as Row[] : [];
    if (doPortraits) total += ports.length;
    if (doCg) total += Array.isArray(ch.cg) ? ch.cg.length : 0;
    if (doMotions) total += Array.isArray(ch.motions) ? ch.motions.length : 0;
    if (doVoices && String(ch.voiceBundle || '')) total += 1;
    if (doStories) {
      const myStories = storiesMeta.filter(s => storyBelongsToCharacter(s, String(ch.id)));
      total += myStories.length;
    }
  }
  writer.patch({ phase: scope, targets: total, checked: 0, saved: 0, skipped: 0 }, true);

  const meta = source.getCatalogMeta();
  const voiceLabels: Record<string, string> = meta.voiceLabels || {};

  for (const ch of targetsChars) {
    const cid = String(ch.id);
    const portraits = Array.isArray(ch.portraits) ? ch.portraits as Row[] : [];
    if (doPortraits && portraits.length) {
      // Spine portrait slots batch-export via exportSpines; PNG slots batch via resolveImages.
      const spineModels = portraits.filter(p => p.model)
        .map(p => skeletons.find(s => s.id === p.model))
        .filter((s): s is Row => !!s);
      if (spineModels.length) {
        try {
          const res = await source.exportSpines(spineModels.map(s => ({ bundle: String(s.bundle), asset: String(s.asset), defaultIdle: String(s.defaultIdle || '') })));
          for (const slot of portraits) {
            if (!slot.model) continue;
            const sk = skeletons.find(s => s.id === slot.model);
            if (!sk) continue;
            const hit = res[`${sk.bundle}\n${sk.asset}`] as Row | undefined;
            if (hit?.ok) {
              slot.downloaded = true;
              slot.file = String(hit.file || spineJsonRel(String(sk.bundle), String(sk.asset)));
              sk.animations = (hit.animations as string[]) || sk.animations;
              sk.skins = (hit.skins as string[]) || sk.skins;
              sk.defaultAnimation = String(hit.defaultAnimation || sk.defaultAnimation || '');
              bump(true, String(slot.label || cid));
            } else bump(false, String(slot.label || cid), String(hit?.error || 'Spine 导出失败'));
          }
        } catch (err) {
          for (const slot of portraits.filter(p => p.model)) bump(false, String(slot.label || cid), String(err));
        }
      }
      const pngSlots = portraits.filter(p => !p.model && p.u);
      if (pngSlots.length) {
        try {
          const r = await source.resolveImages('img', pngSlots.map(p => String(p.u)));
          for (const slot of pngSlots) {
            const hit = r[String(slot.u)];
            if (hit?.ok) {
              slot.downloaded = true;
              slot.file = String(hit.file || slot.file);
              bump(true, String(slot.label || cid));
            } else bump(false, String(slot.label || cid), hit?.error);
          }
        } catch (err) {
          for (const slot of pngSlots) bump(false, String(slot.label || cid), String(err));
        }
      }
      saveIndex();
    }

    if (doCg && Array.isArray(ch.cg) && ch.cg.length) {
      const cgItems = ch.cg as Row[];
      // Batch in chunks of 40 so each Python texture load handles a bundle group comfortably.
      for (let i = 0; i < cgItems.length; i += 40) {
        const chunk = cgItems.slice(i, i + 40);
        try {
          const r = await source.resolveImages('cg', chunk.map(c => String(c.u || '')));
          for (const c of chunk) {
            const hit = r[String(c.u || '')];
            if (hit?.ok) { c.downloaded = true; bump(true, String(c.label || c.name || '')); }
            else bump(false, String(c.label || c.name || c.u), hit?.error);
          }
        } catch (err) {
          for (const c of chunk) bump(false, String(c.label || c.u), String(err));
        }
      }
      saveIndex();
    }

    if (doMotions && Array.isArray(ch.motions) && ch.motions.length) {
      const motions = ch.motions as Row[];
      try {
        const res = await source.exportSpines(motions.map(m => ({ bundle: String(m.bundle), asset: String(m.asset), defaultIdle: String(m.defaultIdle || '1') })));
        for (const m of motions) {
          const hit = res[`${m.bundle}\n${m.asset}`] as Row | undefined;
          if (hit?.ok) {
            m.downloaded = true;
            m.file = String(hit.file || spineJsonRel(String(m.bundle), String(m.asset)));
            m.atlas = String(hit.atlas || spineAtlasRel(String(m.bundle), String(m.asset)));
            m.animations = (hit.animations as string[]) || m.animations;
            m.skins = (hit.skins as string[]) || m.skins;
            m.defaultAnimation = String(hit.defaultAnimation || m.defaultAnimation || '');
            bump(true, String(m.label || m.asset || ''));
          } else bump(false, String(m.label || m.asset || ''), String(hit?.error || '动态 CG 导出失败'));
        }
      } catch (err) {
        for (const m of motions) bump(false, String(m.label || m.asset), String(err));
      }
      saveIndex();
    }

    if (doVoices && String(ch.voiceBundle || '')) {
      const bundles = new Set<string>([String(ch.voiceBundle)]);
      for (const v of (Array.isArray(ch.voices) ? ch.voices as Row[] : [])) {
        const u = String(v.u || '');
        const idx = u.lastIndexOf('/');
        if (idx > 0) bundles.add(u.slice(0, idx));
      }
      let okAny = false;
      for (const vb of bundles) {
        try {
          const exported = await source.exportVoiceBundle(vb);
          if (exported.length) okAny = true;
          const byClip = new Map<string, { clip: string; file: string }>(exported.map(e => [e.clip.toLowerCase(), e]));
          const voices = Array.isArray(ch.voices) ? ch.voices as Row[] : [];
          const present = new Set(voices.map(v => String(v.u || '').toLowerCase()));
          const extras: Row[] = [];
          for (const v of voices) {
            const u = String(v.u || '');
            const vi = u.lastIndexOf('/');
            if (vi <= 0) continue;
            const vBundle = u.slice(0, vi), vClip = u.slice(vi + 1);
            if (vBundle.toLowerCase() !== vb.toLowerCase()) continue;
            const exp = byClip.get(vClip.toLowerCase());
            if (exp) {
              v.file = exp.file; v.downloaded = true;
              const lblKey = `${vb.toLowerCase()}\n${exp.clip.toLowerCase()}`;
              if (voiceLabels[lblKey] && v.label === v.name) v.label = voiceLabels[lblKey];
            }
          }
          for (const e of exported) {
            const vk = `${vb}/${e.clip}`.toLowerCase();
            if (present.has(vk)) continue;
            const lblKey = `${vb.toLowerCase()}\n${e.clip.toLowerCase()}`;
            extras.push({
              file: e.file, u: `${vb}/${e.clip}`, name: e.clip,
              label: voiceLabels[lblKey] || e.clip, group: '全部语音', downloaded: true,
            });
          }
          const mergedVoices: Row[] = [...voices, ...extras];
          ch.voices = mergedVoices;
          ch.voiceAvailable = mergedVoices.length > 0;
        } catch (err) {
          warnings.push({ item: vb, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (okAny) bump(true, `角色语音 ${cid}`);
      else bump(false, `角色语音 ${cid}`, '语音包导出失败');
      saveIndex();
    }

    if (doStories) {
      const myStories = storiesMeta.filter(s => storyBelongsToCharacter(s, cid));
      for (const s of myStories) {
        const data = readJsonFile<Row | null>(path.join(root, 'library', String(s.file)), null);
        if (!data || !Array.isArray(data.lines)) { bump(false, String(s.title || s.id)); continue; }
        const lines = data.lines as CompiledLine[];
        const bgSet = new Set<string>(), bgmSet = new Set<string>();
        for (const ln of lines) {
          if (ln.bg) bgSet.add(ln.bg.includes('/') ? ln.bg : `bg/${ln.bg}`);
          if (ln.bgm && ln.bgm.toLowerCase() !== 'stop') bgmSet.add(ln.bgm);
        }
        let okBg = 0, reqBg = 0;
        if (bgSet.size) {
          try {
            const r = await source.resolveImages('bg', [...bgSet]);
            reqBg = bgSet.size;
            okBg = Object.values(r).filter(x => x.ok).length;
          } catch { /* ignore */ }
        }
        let okBgm = 0;
        if (bgmSet.size) {
          try {
            const r = await source.exportAudioClips('bgm', [...bgmSet], 'bgm');
            okBgm = Object.values(r).filter(x => x.ok).length;
          } catch { /* ignore */ }
        }
        const units = (reqBg > 0 || bgmSet.size > 0) && okBg + okBgm === 0;
        bump(!units, String(s.title || s.id), '该剧的背景或 BGM 暂未导出');
      }
      saveIndex();
    }
  }

  const hasAnySaved = saved > 0;
  const targetsAreZero = Number(writer.state().targets) === 0;
  const finalState = hasAnySaved || targetsAreZero ? 'ready' : 'failed';
  const failedCount = hasAnySaved ? 0 : (saved + skipped > 0 ? skipped : 1);
  writer.patch({
    state: finalState,
    phase: 'done',
    checked: Number(writer.state().checked || 0),
    saved, skipped,
    failed: failedCount,
    placeholders: skipped,
    warnings,
    finished: new Date().toISOString(),
  }, true);
  // Keep stories marked downloaded=true (built in), update character.collected based on downloaded portrait/cg presence.
  for (const ch of targetsChars) {
    const hasP = Array.isArray(ch.portraits) && (ch.portraits as Row[]).some(p => p.downloaded);
    const hasC = Array.isArray(ch.cg) && (ch.cg as Row[]).some(c => c.downloaded);
    const hasV = Array.isArray(ch.voices) && (ch.voices as Row[]).some(v => v.downloaded);
    const hasM = Array.isArray(ch.motions) && (ch.motions as Row[]).some(m => m.downloaded);
    ch.collected = !!(hasP || hasC || hasV || hasM);
  }
  saveIndex();
  return writer.state();
}
