import path from 'node:path';
import { collectionScope, mapLimit, syncCatalogData } from './catalog.ts';
import { getSource, readJsonFile, writeJsonFile, type FetchFn } from './source.ts';
import { RESOLVE_KINDS } from './constants.ts';
import type { StoryDoc } from './story.ts';

export { collectionScope };

export function statusPath(root: string): string {
  return path.join(root, 'state/sapphirer_rebirth-status.json');
}

export interface CollectProgress {
  state: 'running' | 'ready' | 'failed';
  phase: string;
  scope: string;
  roles: string[];
  targets: number;
  checked: number;
  saved: number;
  skipped: number;
  failed: number;
  errors: string[];
  message?: string;
  started: string;
  finished?: string;
  pid: number;
}

interface PortraitItem { phase?: string; label?: string; file?: string; model?: string; portraitKey?: string; downloaded?: boolean }
interface CgItem { id?: string; label?: string; file?: string; tag?: string; bgKey?: string; bannerKey?: string; downloaded?: boolean }
interface VoiceItem { tag?: string; label?: string; group?: string; voiceKey?: string; file?: string }
interface CharacterEntry {
  id: string;
  name?: string;
  icon?: string;
  iconKey?: string;
  overview?: boolean;
  portraits?: PortraitItem[];
  cg?: CgItem[];
  voices?: VoiceItem[];
  stories?: string[];
  collected?: boolean;
  collectedScopes?: string[];
}
interface LibraryIndex {
  characters?: CharacterEntry[];
  stats?: Record<string, number>;
}

interface Task {
  kind: string;
  u: string;
  label: string;
  apply?: (file: string) => void;
}

function storyDoc(root: string, storyId: string): StoryDoc | null {
  if (!/^[a-z0-9-]+$/.test(storyId)) return null;
  return readJsonFile<StoryDoc | null>(path.join(root, 'library/stories', `${storyId}.json`), null);
}

function buildTasks(root: string, c: CharacterEntry, scope: string): Task[] {
  const tasks: Task[] = [];
  const seen = new Set<string>();
  const push = (kind: string, u: unknown, label: string, apply?: (file: string) => void) => {
    if (!u || !RESOLVE_KINDS.includes(kind as (typeof RESOLVE_KINDS)[number])) return;
    const key = `${kind}:${String(u)}`;
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({ kind, u: String(u), label, apply });
  };

  const scopes = scope === 'all' ? ['portraits', 'cg', 'voices'] : [scope];

  for (const s of scopes) {
    if (s === 'portraits' || s === 'motions') {
      for (const p of c.portraits || []) {
        if (p.portraitKey && s === 'portraits') {
          push('portrait', p.portraitKey, `${c.name || c.id} ${p.label || '立绘'}`, file => { p.file = file; p.downloaded = true; });
        }
        if (p.file && p.file.startsWith('spine:')) {
          push('spine', p.file.slice(6), `${c.name || c.id} ${p.label || '动态立绘'}`);
        }
      }
      if (s === 'portraits' && c.iconKey) {
        push('icon', c.iconKey, `${c.name || c.id} 头像`, file => { c.icon = file; });
      }
    }
    if (s === 'cg') {
      for (const item of c.cg || []) {
        if (item.bannerKey) push('banner', item.bannerKey, `${c.name || c.id} ${item.label || '横幅'}`, file => { item.file = file; item.downloaded = true; });
        else if (item.bgKey || item.tag) push('bg', item.bgKey || item.tag, `${c.name || c.id} ${item.label || '背景'}`, file => { item.file = file; item.downloaded = true; });
      }
    }
    if (s === 'voices') {
      for (const v of c.voices || []) {
        if (v.voiceKey) push('voice', v.voiceKey, `${c.name || c.id} ${v.label || v.tag || '语音'}`, file => { v.file = file; });
      }
    }
    if (s === 'stories') {
      const ids = c.stories || [];
      const voices = new Set<string>();
      const bgs = new Set<string>();
      const portraits = new Set<string>();
      const faces = new Set<string>();
      // Bound per-run prefetch so accidental clicks stay manageable.
      const voiceCap = c.overview ? 0 : 1500;
      const mediaCap = c.overview ? 350 : 900;
      let totalMedia = 0;
      for (const sid of ids) {
        const doc = storyDoc(root, sid);
        if (!doc) continue;
        if (voices.size < voiceCap) for (const v of doc.voices || []) if (voices.size < voiceCap) voices.add(v);
        for (const b of doc.bgs || []) if (b && totalMedia < mediaCap) { bgs.add(b); totalMedia++; }
        for (const a of doc.actors || []) {
          if (a.p && portraits.size < 80) portraits.add(a.p);
          for (const f of a.f || []) if (f && faces.size < 200) faces.add(f);
        }
      }
      for (const v of voices) push('voice', v, `剧情配音 ${v.split('/').pop()}`);
      for (const b of bgs) push('bg', b, `剧情背景 ${b}`);
      for (const p of portraits) push('portrait', p, `剧情立绘 ${p}`);
      for (const f of faces) push('face', f, `剧情表情 ${f}`);
    }
  }
  return tasks;
}

export async function collect(
  root: string,
  opts: { roles?: string[]; scope?: string; fetchResource?: FetchFn },
): Promise<CollectProgress> {
  const scope = collectionScope(opts.scope || 'all');
  const fetcher = opts.fetchResource || globalThis.fetch.bind(globalThis);
  const indexFile = path.join(root, 'library/index.json');
  let index = readJsonFile<LibraryIndex | null>(indexFile, null);
  if (!index?.characters?.length) {
    await syncCatalogData(root, fetcher);
    index = readJsonFile<LibraryIndex>(indexFile, {});
  }

  const roles = (opts.roles && opts.roles.length ? opts.roles : ['main']).map(String);
  const charsById = new Map((index.characters || []).map(c => [String(c.id), c]));
  for (const id of roles) if (!charsById.has(id)) throw new Error(`未找到角色：${id}`);

  const allTasks: Array<{ role: string; task: Task }> = [];
  for (const role of roles) {
    const c = charsById.get(role);
    if (!c) continue;
    for (const task of buildTasks(root, c, scope)) allTasks.push({ role, task });
  }

  const state: CollectProgress = {
    state: 'running', phase: scope, scope, roles,
    targets: allTasks.length, checked: 0, saved: 0, skipped: 0, failed: 0,
    errors: [], message: `准备下载 ${allTasks.length} 项资源…`,
    started: new Date().toISOString(), pid: process.pid,
  };
  const save = () => {
    try { writeJsonFile(statusPath(root), state); } catch { /* ignore transient write errors */ }
  };
  save();

  const source = getSource(root, fetcher);
  const touchedRoles = new Set<string>();

  await mapLimit(allTasks, 6, async ({ role, task }) => {
    try {
      const res = await source.resolve(task.kind, task.u) as { file?: string };
      if (!res?.file) throw new Error('解析结果缺少文件路径');
      task.apply?.(res.file);
      state.saved += 1;
    } catch (error) {
      state.skipped += 1;
      state.failed = state.skipped;
      if (state.errors.length < 40) {
        state.errors.push(`${task.label}（${task.u}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    touchedRoles.add(role);
    state.checked += 1;
    if (state.checked % 5 === 0 || state.checked === state.targets) {
      state.message = `已处理 ${state.checked}/${state.targets}（成功 ${state.saved}，跳过 ${state.skipped}）`;
      save();
    }
  });

  for (const role of touchedRoles) {
    const c = charsById.get(role);
    if (!c) continue;
    const scopesSet = new Set([...(c.collectedScopes || []), ...(scope === 'all' ? ['portraits', 'cg', 'voices'] : [scope])]);
    c.collectedScopes = Array.from(scopesSet);
    if (scope === 'all' || scope === 'portraits') c.collected = true;
  }

  // Persist file pointers into library/index.json before reporting ready so reloads see downloaded files.
  try {
    writeJsonFile(indexFile, index);
  } catch (error) {
    state.errors.push(`写入索引失败：${error instanceof Error ? error.message : String(error)}`);
  }

  state.phase = 'done';
  state.message = `下载完成（成功 ${state.saved} 项，跳过/缺失 ${state.skipped} 项）。`;
  state.finished = new Date().toISOString();
  state.state = state.saved === 0 && state.skipped > 0 ? 'failed' : 'ready';
  save();
  return state;
}
