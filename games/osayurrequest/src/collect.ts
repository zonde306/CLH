import path from 'node:path';
import { collectionScope, syncCatalogData } from './catalog.ts';
import { RESOLVE_KINDS } from './constants.ts';
import { getMediaResolver } from './media.ts';
import { defaultFetchResource, mapLimit, readJsonFile, writeJsonFile, type FetchFn } from './source.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state/osayurrequest-status.json');
}

interface RawLine {
  scene?: string;
  voice?: string;
  bgm?: string;
  se?: string;
  npcId?: string;
  spine?: string | string[];
}

interface StoryRaw {
  dialogList?: RawLine[];
}

interface LibraryCharacter {
  id: string;
  name?: string;
  icon?: string;
  iconKey?: string;
  portraits?: Array<{ model?: string }>;
  cg?: Array<{ kind?: string; key?: string; thumbKey?: string; file?: string }>;
  motions?: Array<{ modelKind?: string; spineKey?: string; videoKey?: string; kind?: string }>;
  voices?: Array<{ voiceKey?: string; file?: string }>;
  collected?: boolean;
  collectedScopes?: string[];
}

interface LibraryIndex {
  characters?: LibraryCharacter[];
  stories?: Array<{ id: string; file: string; character?: string; characters?: string[] }>;
  skeletons?: Array<{ id: string; kind?: string; spineKey?: string }>;
}

interface Task {
  kind: string;
  u: string;
  variant?: string;
  label: string;
  apply?: (rel: string) => void;
}

function storyIdsForCharacter(index: LibraryIndex, charId: string): Array<{ id: string; file: string }> {
  const list = index.stories || [];
  if (charId === 'main') return list.map(s => ({ id: s.id, file: s.file }));
  return list.filter(s => s.character === charId || (s.characters || []).includes(charId)).map(s => ({ id: s.id, file: s.file }));
}

export function collectStoryMediaKeys(root: string, storyFiles: Array<{ id: string; file: string }>) {
  const voices = new Set<string>();
  const bgms = new Set<string>();
  const ses = new Set<string>();
  const bgs = new Set<string>();
  const figures = new Set<string>();
  const spines = new Set<string>();
  const npcIds = new Set<string>();
  const storiesDir = path.join(root, 'library/stories');
  const meta = readJsonFile<{ npcs?: Record<string, { figure?: string; isStatic?: number }> }>(path.join(storiesDir, 'meta.json'), {});
  const npcs = meta.npcs || {};

  for (const sf of storyFiles) {
    const raw = readJsonFile<StoryRaw | null>(path.join(root, 'library', sf.file), null);
    for (const d of raw?.dialogList || []) {
      if (d.voice) voices.add(d.voice);
      if (d.bgm) bgms.add(String(d.bgm).replace(/^mp3\//, ''));
      if (d.se) ses.add(String(d.se));
      if (d.scene) {
        const sc = String(d.scene);
        if (sc.startsWith('[video]')) {
          const stem = sc.slice(7).trim();
          if (stem) bgs.add(`video:${stem}`);
        } else if (!sc.startsWith('[')) {
          bgs.add(sc);
        }
      }
      if (d.npcId) npcIds.add(String(d.npcId));
      if (d.spine) {
        const arr = Array.isArray(d.spine) ? d.spine : [d.spine];
        const name = String(arr[0] || '');
        if (name && !name.startsWith('[') && name.includes('/')) spines.add(name);
      }
    }
  }
  for (const npcId of npcIds) {
    const npc = npcs[npcId];
    if (!npc?.figure) continue;
    const fig = npc.figure;
    if (npc.isStatic) figures.add(fig);
    else spines.add(fig);
  }
  return { voices, bgms, ses, bgs, figures, spines };
}

function buildTasks(root: string, index: LibraryIndex, c: LibraryCharacter, scope: string): Task[] {
  const tasks: Task[] = [];
  const seen = new Set<string>();
  const push = (kind: string, u: unknown, label: string, variant = '', apply?: (rel: string) => void) => {
    if (!u || !RESOLVE_KINDS.includes(kind as (typeof RESOLVE_KINDS)[number])) return;
    const key = `${kind}:${String(u)}:${variant}`;
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({ kind, u: String(u), label, variant, apply });
  };

  const scopes = scope === 'all' ? ['portraits', 'motions', 'cg', 'voices', 'stories'] : [scope];
  const skeletonById = new Map((index.skeletons || []).map(s => [s.id, s]));

  for (const s of scopes) {
    if (s === 'portraits') {
      if (c.iconKey) push('icon', c.iconKey, `${c.name || c.id} 头像`, '', rel => { c.icon = rel; });
      for (const p of c.portraits || []) {
        const sk = p.model ? skeletonById.get(p.model) : undefined;
        if (sk?.spineKey) push('spine', sk.spineKey, `${c.name || c.id} Spine 立绘 ${sk.spineKey}`);
      }
    }
    if (s === 'motions') {
      for (const m of c.motions || []) {
        if (m.spineKey) push('spine', m.spineKey, `${c.name || c.id} 动态模型 ${m.spineKey}`);
        if (m.kind === 'video' && m.videoKey) push('video', m.videoKey, `${c.name || c.id} 动态相册视频`);
      }
    }
    if (s === 'cg') {
      for (const item of c.cg || []) {
        if ((item as { hdAvatar?: string }).hdAvatar) push('figure', (item as { hdAvatar?: string }).hdAvatar, `高清立绘 ${(item as { hdAvatar?: string }).hdAvatar}`);
        else if (item.kind === 'bg' && item.key) push('bg', item.key, item.key);
        else if (item.key) {
          if (item.thumbKey) push('cg', item.thumbKey, `缩略图 ${item.thumbKey}`, 'thumb');
          push('cg', item.key, `相册 ${item.key}`, '', rel => { item.file = rel; });
        }
      }
    }
    if (s === 'voices') {
      for (const v of c.voices || []) {
        if (v.voiceKey) push('voice', v.voiceKey, v.voiceKey, '', rel => { v.file = rel; });
      }
    }
    if (s === 'stories') {
      const files = storyIdsForCharacter(index, c.id);
      const media = collectStoryMediaKeys(root, files);
      for (const b of media.bgs) {
        if (b.startsWith('video:')) push('bg', b, `剧情背景 ${b}`);
        else push('bg', b, `剧情背景 ${b}`);
      }
      for (const f of media.figures) push('figure', f, `剧情立绘 ${f}`);
      for (const sp of media.spines) push('spine', sp, `剧情 Spine ${sp}`);
      for (const bgm of media.bgms) push('bgm', bgm, `剧情 BGM ${bgm}`);
      for (const se of media.ses) push('se', se, `剧情音效 ${se}`);
      // Prefetch a bounded slice of story voices; remaining voices resolve on-demand while playing.
      const voiceList = [...media.voices];
      const cap = c.id === 'main' ? 150 : 600;
      for (const v of voiceList.slice(0, cap)) push('voice', v, `剧情配音 ${v}`);
    }
  }
  return tasks;
}

export async function collect(
  root: string,
  opts: { roles?: string[]; scope?: string; fetchResource?: FetchFn } = {},
) {
  const scope = collectionScope(opts.scope || 'all');
  const fetcher = opts.fetchResource || defaultFetchResource();
  const indexFile = path.join(root, 'library/index.json');
  let index = readJsonFile<LibraryIndex | null>(indexFile, null);
  if (!index?.characters?.length) {
    await syncCatalogData(root, fetcher);
    index = readJsonFile<LibraryIndex>(indexFile, {});
  }

  const roles = (opts.roles && opts.roles.length ? opts.roles : ['main']).map(String);
  const charsById = new Map((index.characters || []).map(c => [String(c.id), c]));
  for (const id of roles) if (!charsById.has(id)) throw Object.assign(new Error(`未找到角色：${id}`), { status: 404 });

  const allTasks: Array<{ role: string; task: Task }> = [];
  const globalSeen = new Set<string>();
  for (const role of roles) {
    const c = charsById.get(role);
    if (!c) continue;
    for (const task of buildTasks(root, index, c, scope)) {
      const k = `${task.kind}|${task.u}|${task.variant || ''}`;
      if (globalSeen.has(k)) continue;
      globalSeen.add(k);
      allTasks.push({ role, task });
    }
  }

  const state: Record<string, unknown> = {
    state: 'running', phase: scope, scope, roles,
    targets: allTasks.length, checked: 0, saved: 0, skipped: 0, failed: 0,
    errors: [] as string[], message: `准备下载 ${allTasks.length} 项资源…`,
    started: new Date().toISOString(), pid: process.pid,
  };
  const num = (k: string) => Number(state[k]) || 0;
  const save = () => { try { writeJsonFile(statusPath(root), state); } catch { /* ignore */ } };
  save();

  const resolver = getMediaResolver(root, fetcher);
  const touched = new Set<LibraryCharacter>();
  const errs = state.errors as string[];

  await mapLimit(allTasks, 6, async ({ role, task }) => {
    const c = charsById.get(role);
    if (c) touched.add(c);
    try {
      const res = await resolver.resolve(task.kind, task.u, { variant: task.variant });
      task.apply?.(res.file);
      state.saved = num('saved') + 1;
    } catch (error) {
      state.skipped = num('skipped') + 1;
      state.failed = num('skipped');
      if (errs.length < 60) {
        errs.push(`${task.label}（${task.u}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    state.checked = num('checked') + 1;
    if (num('checked') % 5 === 0 || num('checked') === num('targets')) {
      state.message = `已处理 ${num('checked')}/${num('targets')}（成功 ${num('saved')}，跳过/缺失 ${num('skipped')}）`;
      save();
    }
  });

  const appliedScopes = scope === 'all' ? ['portraits', 'motions', 'cg', 'voices'] : [scope];
  for (const c of touched) {
    c.collectedScopes = [...new Set([...(c.collectedScopes || []), ...appliedScopes])];
    if (scope === 'all' || scope === 'portraits') c.collected = true;
  }
  try { writeJsonFile(indexFile, index); } catch { /* ignore */ }

  state.phase = 'done';
  state.finished = new Date().toISOString();
  state.state = num('saved') === 0 && num('skipped') > 0 ? 'failed' : 'ready';
  state.message = `资源处理完成：成功 ${num('saved')} 项，跳过或缺失 ${num('skipped')} 项。`;
  save();
  return state;
}
