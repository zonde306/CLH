import { loadCatalogMeta, rebuildLibraryIndex, staticCgKeysFor, trustL2dKeysFor, type CatalogMeta } from './catalog.ts';
import { getSource, getBundleMap, type ResolveRequest } from './source.ts';
import { writeStatus, readStatus } from './status.ts';

const active = new Map<string, Promise<void>>();

export const VALID_SCOPES = new Set(['all', 'portraits', 'motions', 'cg', 'stories', 'voices', 'ui', 'story-ui', 'catalog']);

export function normalizeScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (s === 'ui' || s === 'story-ui') return 'stories';
  return VALID_SCOPES.has(s) ? s : 'all';
}

function targetIdsFor(meta: CatalogMeta, inputIds: string[]): string[] {
  const real = new Set(meta.characters.map(c => c.id));
  const collections = new Set(meta.collections.map(c => c.id));
  const out = new Set<string>();
  for (const raw of inputIds) {
    const id = String(raw || '').trim();
    if (!id) continue;
    if (id === 'main') for (const c of meta.characters) out.add(c.id);
    else if (real.has(id) || collections.has(id)) out.add(id);
  }
  return [...out];
}

export function collectPlanFor(meta: CatalogMeta, ids: string[], scope: string, root?: string) {
  const images = new Set<string>();
  const models = new Set<string>();
  const audios = new Set<string>();
  let storiesReady = 0;
  const wantsPortrait = scope === 'all' || scope === 'portraits';
  const wantsMotions = scope === 'all' || scope === 'motions';
  const wantsCg = scope === 'all' || scope === 'cg';
  const wantsVoices = scope === 'all' || scope === 'voices';
  const wantsStories = scope === 'all' || scope === 'stories';
  let bm: Record<string, string[]> = {};
  try { bm = getBundleMap(root) || {}; } catch { bm = {}; }

  for (const id of ids) {
    const ch = meta.characters.find(c => c.id === id);
    if (ch) {
      if (wantsPortrait) {
        for (const k of ch.iconKeys) images.add(k);
        if (ch.iconKey) images.add(ch.iconKey);
        for (const k of ch.fullKeys) images.add(k);
        for (const k of ch.l2dKeys) models.add(k);
      }
      if (wantsMotions) {
        for (const k of ch.stillL2dKeys) models.add(k);
        for (const k of ch.memoryL2dKeys) models.add(k);
        for (const k of trustL2dKeysFor(ch, bm)) models.add(k);
      }
      if (wantsCg) {
        for (const k of staticCgKeysFor(ch, bm)) images.add(k);
      }
      if (wantsVoices) {
        const res = meta.charResources[ch.id];
        if (res) for (const k of Object.keys(res.voices)) audios.add(k);
      }
      if (wantsStories) storiesReady += meta.stories.filter(s => (s.characters || []).includes(ch.id)).length;
    } else {
      // Collection card: icon + story BGs for all/cg, icon for portraits
      const col = meta.collections.find(c => c.id === id);
      if (col?.iconKey) images.add(col.iconKey);
      if (scope === 'all' || scope === 'cg') {
        for (const st of meta.stories) {
          if ((st.characters || []).includes(id) && st.cgThumbKey) images.add(st.cgThumbKey);
        }
      }
      if (wantsStories) storiesReady += meta.stories.filter(s => (s.characters || []).includes(id)).length;
    }
  }

  const phases: Array<{ phase: string; items: ResolveRequest[] }> = [];
  const iconAndFull = [...images].filter(k => k.startsWith('unit_icon/'));
  const portraitImgs = [...images].filter(k => k.startsWith('UnitIllust/'));
  const cgImgs = [...images].filter(k => !k.startsWith('unit_icon/') && !k.startsWith('UnitIllust/'));

  if (iconAndFull.length || portraitImgs.length || (wantsPortrait && models.size)) {
    const items: ResolveRequest[] = [
      ...iconAndFull.map(key => ({ kind: 'image' as const, key })),
      ...portraitImgs.map(key => ({ kind: 'image' as const, key })),
      ...(wantsPortrait ? [...models].filter(k => k.startsWith('UnitLive2D/')).map(key => ({ kind: 'l2d' as const, key })) : []),
    ];
    if (items.length) phases.push({ phase: 'portraits', items });
  }
  if (wantsMotions) {
    const ms = [...models].filter(k => !k.startsWith('UnitLive2D/')).map(key => ({ kind: 'l2d' as const, key }));
    if (ms.length) phases.push({ phase: 'motions', items: ms });
  }
  if (wantsCg && cgImgs.length) phases.push({ phase: 'cg', items: cgImgs.map(key => ({ kind: 'image' as const, key })) });
  if (wantsVoices && audios.size) phases.push({ phase: 'voices', items: [...audios].map(key => ({ kind: 'audio' as const, key })) });
  return { phases, storiesReady };
}

export function startCollect(root: string, fetchResource: any, body: Record<string, unknown>): { ok: boolean; state: string; message?: string } {
  const meta = loadCatalogMeta(root);
  if (!meta) return { ok: false, state: 'failed', message: '角色清单尚未初始化。' };

  const inputIds: string[] = [];
  if (typeof body.id === 'string' && body.id) inputIds.push(body.id);
  if (Array.isArray(body.ids)) inputIds.push(...body.ids.map(String));
  if (Array.isArray(body.roles)) inputIds.push(...(body.roles as unknown[]).map(String));
  const ids = targetIdsFor(meta, inputIds);
  const scope = normalizeScope(body.scope);
  if (!ids.length) return { ok: false, state: 'failed', message: '未指定有效的下载对象。' };

  if (active.has(root)) {
    const cur = readStatus(root);
    return { ok: true, state: 'running', message: cur.message || '已有下载任务正在进行。' };
  }

  writeStatus(root, {
    state: 'running', phase: scope === 'stories' ? 'scripts' : 'portraits', scope,
    roles: ids.length, targets: 0, checked: 0, saved: 0, failed: 0,
    started: new Date().toISOString(), errors: [], message: '准备下载…',
  });

  const task = (async () => {
    try {
      const { phases } = collectPlanFor(meta, ids, scope, root);
      const source = getSource(root, fetchResource);
      const grandTotal = phases.reduce((n, p) => n + p.items.length, 0);
      let checked = 0, saved = 0, failed = 0;
      const errors: Array<{ message: string }> = [];
      let lastWrite = 0;

      const flush = (phase: string, force = false) => {
        const now = Date.now();
        if (!force && now - lastWrite < 450) return;
        lastWrite = now;
        writeStatus(root, {
          state: 'running', phase, scope, roles: ids.length,
          targets: grandTotal, checked, saved, failed,
          errors,
        });
      };
      writeStatus(root, { state: 'running', phase: phases[0]?.phase || 'indexing', scope, roles: ids.length, targets: grandTotal, checked: 0, saved: 0, failed: 0, errors: [] });

      for (const p of phases) {
        // Run in chunks of 96 to keep progress updates fine-grained and queue responsive.
        for (let i = 0; i < p.items.length; i += 96) {
          const slice = p.items.slice(i, i + 96);
          const results = await source.resolveMany(slice);
          for (const r of Object.values(results)) {
            checked++;
            if (r && (r.file || r.ok) && !r.error) saved++;
            else { failed++; if (r?.error) errors.push({ message: String(r.error).slice(0, 200) }); }
          }
          flush(p.phase, true);
        }
      }

      rebuildLibraryIndex(root);
      let finalState: 'ready' | 'failed' | 'partial' = 'ready';
      if (failed > 0) finalState = saved === 0 && grandTotal > 0 ? 'failed' : 'partial';
      writeStatus(root, {
        state: finalState, phase: 'done', scope, roles: ids.length,
        targets: grandTotal, checked: grandTotal, saved, failed,
        finished: new Date().toISOString(), errors,
        message: finalState === 'ready' ? '下载完成。' : `下载完成（成功 ${saved}，失败 ${failed}）。`,
      });
    } catch (err: any) {
      writeStatus(root, { state: 'failed', phase: 'error', finished: new Date().toISOString(), message: String(err?.message || err) });
    } finally {
      active.delete(root);
    }
  })();
  active.set(root, task);
  void task;
  return { ok: true, state: 'running' };
}
