import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readMediaCache } from './khe-api.ts';
import type { AnyMap } from './types.ts';

export interface SeedCharacter {
  id: string;
  masType: number;
  sonType: number;
  kind: 'shikigami' | 'pet';
  name: string;
  qua: number;
  modulstr: string;
  iconId: number;
  sort: number;
}

export interface SeedChatStory {
  id: string;
  kind: 'chat';
  type: string;
  title: string;
  category: string;
  categoryLabel: string;
  label: string;
  preview: string;
  rows: AnyMap[];
  plotMeta: AnyMap;
}

export interface SeedHStory {
  id: string;
  kind: 'h-scene';
  heroId: string;
  itemId: string;
  meta: AnyMap;
  scene: any;
  durationMs: number;
  voiceCount: number;
}

export interface SeedData {
  version: number;
  game: string;
  characters: SeedCharacter[];
  chatStories: SeedChatStory[];
  hStories: SeedHStory[];
}

export interface TimelineItemNorm {
  start: number;
  duration: number;
  resType: number;
  track: number;
  loop: boolean;
  vol: number;
  keyPath: string;
  videoRel: string;
  catVideo: { start: number; end: number } | null;
  text: string;
  speaker: string;
  label: string;
}

export interface FlatScene {
  durationMs: number;
  items: TimelineItemNorm[];
  imageKeyPaths: string[];
  audioList: { keyPath: string; track: number; group: string; label: string; loop: boolean; vol: number }[];
  videoList: { videoRel: string; label: string }[];
  lines: { start: number; duration: number; speaker: string; text: string }[];
}

export const GROUP_H_ALL = 'group-h-all';
export const GROUP_CHAT_ALL = 'group-chat-all';

export function localLibraryFile(root: string, rel: string): string {
  return path.join(root, 'library', rel);
}

export function seedPath(): string {
  const local = path.resolve(__dirname, '../seed/seed.json.gz');
  if (fs.existsSync(local)) return local;
  return path.resolve(process.cwd(), 'games/khe/seed/seed.json.gz');
}

let seedCache: { mtime: number; data: SeedData } | null = null;

export function loadSeed(): SeedData {
  const p = seedPath();
  const st = fs.statSync(p);
  if (seedCache && seedCache.mtime === st.mtimeMs) return seedCache.data;
  const raw = zlib.gunzipSync(fs.readFileSync(p)).toString('utf8');
  const data = JSON.parse(raw) as SeedData;
  seedCache = { mtime: st.mtimeMs, data };
  return data;
}

export function liveStoriesPath(root: string): string {
  return path.join(root, 'state/live-stories.json');
}

export function readLiveStories(root: string): { chatStories: SeedChatStory[]; hStories: SeedHStory[] } {
  try {
    const j = JSON.parse(fs.readFileSync(liveStoriesPath(root), 'utf8'));
    return {
      chatStories: Array.isArray(j.chatStories) ? j.chatStories : [],
      hStories: Array.isArray(j.hStories) ? j.hStories : []
    };
  } catch {
    return { chatStories: [], hStories: [] };
  }
}

export function writeLiveStories(root: string, value: { chatStories: SeedChatStory[]; hStories: SeedHStory[] }): void {
  const p = liveStoriesPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, p);
}

export function allChatStories(root: string): SeedChatStory[] {
  const seed = loadSeed().chatStories;
  const byId = new Map<string, SeedChatStory>();
  for (const c of seed) byId.set(c.id, c);
  for (const c of readLiveStories(root).chatStories) byId.set(c.id, c);
  return [...byId.values()];
}

export function allHStories(root: string): SeedHStory[] {
  const seed = loadSeed().hStories;
  const byId = new Map<string, SeedHStory>();
  for (const h of seed) byId.set(h.id, h);
  for (const h of readLiveStories(root).hStories) byId.set(h.id, h);
  return [...byId.values()];
}

export function normMediaRel(jpPath: string, resName: string): string {
  let p = String(jpPath || '').trim().replace(/^\/+/, '');
  const n = String(resName || '').trim();
  if (!p || !n) return '';
  if (!p.startsWith('khe/')) {
    if (p.startsWith('mg/')) p = `khe/${p}`;
    else if (p.startsWith('remote/')) p = `khe/mg/${p}`;
    else p = `khe/${p}`;
  }
  return `${p}/${n}`;
}

export function toKeyPath(rel: string): string {
  const clean = String(rel || '').trim().replace(/^\/+/, '');
  if (!clean) return '';
  return clean.startsWith('khe/') ? clean : `khe/${clean}`;
}

function audioGroup(track: number): string {
  if (track === 5) return 'BGM';
  if (track === 2) return '角色语音';
  return '音效与喘息';
}

export function flattenHScene(hEntry: SeedHStory): FlatScene {
  const scene = hEntry.scene || {};
  const timeline: any[] = Array.isArray(scene.timeLine) ? scene.timeLine : [];
  const items: TimelineItemNorm[] = [];
  const imageMap = new Map<string, string>();
  const audioMap = new Map<string, FlatScene['audioList'][number]>();
  const videoMap = new Map<string, string>();
  let blockOffset = 0;
  let maxEnd = 0;

  for (const block of timeline) {
    const blockDur = Number(block.duration || 0) || 0;
    const content = block.content || {};
    for (const [key, rawList] of Object.entries(content)) {
      const startRel = Number(key) || 0;
      const list = Array.isArray(rawList) ? rawList : [rawList];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const it: any = raw;
        const resType = Number(it.resType || 0);
        const track = Number(it.track || 0);
        const duration = Number(it.duration || blockDur || 0) || 0;
        const start = blockOffset + startRel;
        maxEnd = Math.max(maxEnd, start + duration);
        const jp = it.resDatas?.jp || {};
        const textData = jp.textData || {};
        const text = String(textData.text || textData.textRichTag || '').trim();
        const speaker = String(textData.speakerText || textData.speakerTextRichTag || '').trim();
        let keyPath = '';
        let videoRel = '';
        let label = text ? text.slice(0, 28) : (speaker || `轨道 ${track}`);
        const cutEnd = Number(it.catVideo?.videoCutEnd || 0);
        const catVideo = cutEnd > 0 ? { start: Number(it.catVideo?.videoCutStart || 0), end: cutEnd } : null;

        if (resType === 3) {
          keyPath = toKeyPath(normMediaRel(jp.path, jp.resName));
          if (keyPath) imageMap.set(keyPath, label);
        } else if (resType === 4) {
          keyPath = toKeyPath(normMediaRel(jp.path, jp.resName));
          if (keyPath && !audioMap.has(keyPath)) {
            audioMap.set(keyPath, {
              keyPath,
              track,
              group: audioGroup(track),
              label,
              loop: Boolean(it.loop),
              vol: it.vol == null ? 100 : Number(it.vol)
            });
          }
        } else if (resType === 2) {
          videoRel = normMediaRel(jp.path, jp.resName);
          if (videoRel) {
            label = 'H 动态片段';
            if (!videoMap.has(videoRel)) videoMap.set(videoRel, label);
          }
        } else if (resType === 1) {
          label = text ? text.slice(0, 28) : '文本';
        }

        items.push({
          start,
          duration,
          resType,
          track,
          loop: Boolean(it.loop),
          vol: it.vol == null ? 100 : Number(it.vol),
          keyPath,
          videoRel,
          catVideo,
          text,
          speaker,
          label
        });
      }
    }
    blockOffset += blockDur;
    maxEnd = Math.max(maxEnd, blockOffset);
  }

  items.sort((a, b) => a.start - b.start);
  const lines = items
    .filter(it => it.text && it.resType === 1)
    .map(it => ({ start: it.start, duration: Math.max(800, it.duration), speaker: it.speaker, text: it.text }));

  let durationMs = blockOffset || maxEnd || Number(hEntry.durationMs || 0) || 60000;
  if (durationMs <= 0) durationMs = 60000;
  return {
    durationMs,
    items,
    imageKeyPaths: [...imageMap.keys()],
    audioList: [...audioMap.values()],
    videoList: [...videoMap.keys()].map(videoRel => ({ videoRel, label: videoMap.get(videoRel) || '视频' })),
    lines
  };
}

export function buildHStoryFile(root: string, hEntry: SeedHStory): AnyMap {
  const flat = flattenHScene(hEntry);
  const cache = readMediaCache(root);
  const heroName = String(hEntry.meta?.heroName || hEntry.heroId);
  const coverKp = toKeyPath(String(hEntry.meta?.bgImg || ''));
  const coverCache = coverKp ? cache[coverKp] : undefined;
  const titleLabel = String(hEntry.meta?.unlockDesc || hEntry.meta?.popTxt || '').trim();
  return {
    kind: 'h-scene',
    id: hEntry.id,
    title: `${heroName} · ${titleLabel || `H 场景 ${hEntry.itemId}`}`,
    heroId: hEntry.heroId,
    heroName,
    itemId: String(hEntry.itemId),
    durationMs: flat.durationMs,
    coverKeyPath: coverKp,
    coverCachedFile: coverCache && fs.existsSync(localLibraryFile(root, coverCache.rel)) ? coverCache.rel : null,
    bgmEndingFadeDurationMs: Number(hEntry.scene?.bgmEndingFadeDurationMs || 0),
    scaleContent: Array.isArray(hEntry.scene?.scaleContent) ? hEntry.scene.scaleContent.slice(0, 50) : [],
    items: flat.items,
    lines: flat.lines
  };
}

export function buildChatStoryFile(chat: SeedChatStory): AnyMap {
  const pm = chat.plotMeta || {};
  return {
    kind: 'chat',
    id: chat.id,
    title: chat.title || chat.label || chat.id,
    rows: chat.rows,
    bgImg: pm.bgImg || '',
    bgType: pm.bgType || '',
    popTxt: pm.popTxt || '',
    desc: pm.desc || '',
    open: pm.open,
    plotMtype: pm.plotMtype
  };
}

export function writeAllStoryFiles(root: string): { count: number } {
  const dir = localLibraryFile(root, 'stories');
  fs.mkdirSync(dir, { recursive: true });
  let count = 0;
  const writeJson = (id: string, obj: unknown) => {
    const dest = path.join(dir, `${id}.json`);
    const content = JSON.stringify(obj);
    try {
      if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === content) { count++; return; }
    } catch { /* rewrite */ }
    const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, content);
    try { fs.renameSync(tmp, dest); } catch { fs.writeFileSync(dest, content); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
    count++;
  };
  for (const c of allChatStories(root)) writeJson(c.id, buildChatStoryFile(c));
  for (const h of allHStories(root)) writeJson(h.id, buildHStoryFile(root, h));
  return { count };
}

function portraitsDownloadedMap(root: string): Record<string, boolean> {
  try {
    const p = path.join(root, 'state/portraits-downloaded.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function ensureSeedIconsInLibrary(root: string): number {
  const seedIconDir = path.resolve(__dirname, '../seed/icons');
  if (!fs.existsSync(seedIconDir)) return 0;
  const libIconDir = localLibraryFile(root, 'cdn/icons/card');
  fs.mkdirSync(libIconDir, { recursive: true });
  let n = 0;
  for (const name of fs.readdirSync(seedIconDir)) {
    if (!name.endsWith('.png')) continue;
    const dest = path.join(libIconDir, name);
    if (!fs.existsSync(dest)) {
      try {
        fs.copyFileSync(path.join(seedIconDir, name), dest);
        n++;
      } catch { /* ignore copy races */ }
    }
  }
  return n;
}

export function buildLibraryIndex(root: string): AnyMap {
  const seed = loadSeed();
  ensureSeedIconsInLibrary(root);
  writeAllStoryFiles(root);

  const cache = readMediaCache(root);
  const cachedEntry = (kp: string) => {
    const e = cache[kp];
    if (!e) return null;
    return fs.existsSync(localLibraryFile(root, e.rel)) ? e : null;
  };
  const portraitsDl = portraitsDownloadedMap(root);
  const hStories = allHStories(root);
  const chatStories = allChatStories(root);

  const hByHero = new Map<string, SeedHStory[]>();
  const hMediaOwner = new Map<string, { images: Map<string, string>; audio: Map<string, { label: string; group: string }> }>();
  const hMetaList: AnyMap[] = [];

  for (const h of hStories) {
    const list = hByHero.get(h.heroId) || [];
    list.push(h);
    hByHero.set(h.heroId, list);
    const flat = flattenHScene(h);
    let owner = hMediaOwner.get(h.heroId);
    if (!owner) {
      owner = { images: new Map(), audio: new Map() };
      hMediaOwner.set(h.heroId, owner);
    }
    for (const kp of flat.imageKeyPaths) {
      if (!owner.images.has(kp)) owner.images.set(kp, `H 场景 ${h.itemId} CG`);
    }
    const coverKp = toKeyPath(String(h.meta?.bgImg || ''));
    if (coverKp && !owner.images.has(coverKp)) owner.images.set(coverKp, `H 场景 ${h.itemId} 缩略图`);
    for (const a of flat.audioList) {
      if (!owner.audio.has(a.keyPath)) owner.audio.set(a.keyPath, { label: a.label, group: a.group });
    }

    const totalVoices = new Set(flat.items.filter(it => it.track === 2 && it.keyPath).map(it => it.keyPath)).size;
    let savedVoices = 0;
    for (const a of flat.audioList) if (a.track === 2 && cachedEntry(a.keyPath)) savedVoices++;
    const titleLabel = String(h.meta?.unlockDesc || '').trim();
    hMetaList.push({
      id: h.id,
      scriptId: h.id,
      file: `stories/${h.id}.json`,
      title: `${h.meta?.heroName || h.heroId} · ${titleLabel || `H 场景 ${h.itemId}`}`,
      character: h.heroId,
      characters: [h.heroId, GROUP_H_ALL],
      category: 'h-scene',
      categoryLabel: 'H シーン剧情',
      kindLabel: 'H シーン',
      adult: true,
      downloaded: true,
      complete: true,
      dialogue: flat.lines.length,
      voiceTotal: totalVoices,
      voiceSaved: savedVoices,
      tags: savedVoices >= totalVoices && totalVoices > 0 ? ['成人', '完整', '内置'] : ['成人', '内置']
    });
  }

  const chatMetaList: AnyMap[] = chatStories.map(c => ({
    id: c.id,
    scriptId: c.id,
    file: `stories/${c.id}.json`,
    title: c.title || c.label || c.id,
    character: GROUP_CHAT_ALL,
    characters: [GROUP_CHAT_ALL],
    category: 'chat',
    categoryLabel: 'チャット剧情',
    kindLabel: 'チャット剧情',
    downloaded: true,
    complete: true,
    dialogue: Array.isArray(c.rows) ? c.rows.length : 0,
    voiceTotal: 0,
    voiceSaved: 0,
    tags: ['内置']
  }));

  const characters: AnyMap[] = [];
  const skeletons: AnyMap[] = [];
  const seenMods = new Set<string>();

  const makeCharacter = (c: SeedCharacter) => {
    const iconRel = `cdn/icons/card/${c.id}.png`;
    const iconExists = fs.existsSync(localLibraryFile(root, iconRel));
    const mod = c.modulstr || '';
    const portraits: AnyMap[] = [];
    if (mod) {
      portraits.push({ id: `live_${c.id}`, phase: 'live', label: '动态立绘（骨骼）', model: `skel_${mod}`, modulstr: mod });
      if (!seenMods.has(mod)) {
        seenMods.add(mod);
        skeletons.push({
          id: `skel_${mod}`,
          kind: 'portrait',
          name: mod,
          label: c.name,
          modulstr: mod,
          cdnBase: `figure/${mod}`,
          localDir: `res/figure/${mod}`,
          defaultAnimation: 's',
          animations: ['s', 'sb'],
          iconRel: `cdn/icons/card/${c.id}.png`
        });
      }
    }
    if (iconExists) {
      portraits.push({ id: `icon_${c.id}`, phase: 'icon', label: '卡面头像', file: iconRel });
    }

    const owner = hMediaOwner.get(c.id);
    const cg: AnyMap[] = [];
    const voices: AnyMap[] = [];
    if (owner) {
      for (const [kp, label] of owner.images.entries()) {
        const e = cachedEntry(kp);
        if (e && (e.mime.startsWith('image/') || /\.(png|jpg|jpeg|webp)$/i.test(e.rel))) {
          cg.push({ id: kp, label, file: e.rel, downloaded: true });
        }
      }
      for (const [kp, info] of owner.audio.entries()) {
        const e = cachedEntry(kp);
        if (e && e.kind === 'audio') {
          voices.push({ id: kp, label: info.label, name: info.label, group: info.group, file: e.rel, downloaded: true });
        }
      }
    }

    const ownH = (hByHero.get(c.id) || []).map(h => h.id);
    const hasSkeletonLocal = Boolean(mod && fs.existsSync(localLibraryFile(root, `res/figure/${mod}/bones_ske.json`)));
    return {
      id: c.id,
      key: c.id,
      name: c.name,
      kind: c.masType === 168 ? 'pet' : 'chara',
      masType: c.masType,
      sonType: c.sonType,
      modulstr: mod,
      rarityId: c.qua ? String(c.qua) : '',
      rarityLabel: c.qua ? `品質 ${c.qua}` : '其他',
      icon: iconExists ? iconRel : null,
      outfits: [],
      portraits,
      cg,
      voices,
      storyIds: ownH,
      collected: hasSkeletonLocal || cg.length > 0 || voices.length > 0 || Boolean(portraitsDl[mod])
    };
  };

  // H 场景合集卡（汇总全部 86+ 个 H 剧本，按作品完整时间轴播放）
  characters.push({
    id: GROUP_H_ALL,
    key: GROUP_H_ALL,
    name: `H シーン合集（${hStories.length}）`,
    kind: 'group',
    outfits: [],
    storyIds: hStories.map(h => h.id),
    collected: true,
    icon: null,
    rarityId: '',
    rarityLabel: '合集'
  });
  characters.push({
    id: GROUP_CHAT_ALL,
    key: GROUP_CHAT_ALL,
    name: `チャット剧情合集（${chatStories.length}）`,
    kind: 'group',
    outfits: [],
    storyIds: chatStories.map(c => c.id),
    collected: true,
    icon: null,
    rarityId: '',
    rarityLabel: '合集'
  });

  const sortedChars = [...seed.characters].sort((a, b) => (a.sort - b.sort) || (a.masType - b.masType) || (a.sonType - b.sonType));
  for (const c of sortedChars) characters.push(makeCharacter(c));

  const raritySet = new Set<string>();
  for (const c of seed.characters) if (c.qua) raritySet.add(String(c.qua));
  const rarities = [...raritySet].sort((a, b) => Number(a) - Number(b));

  return {
    version: 1,
    game: 'khe',
    updatedAt: new Date().toISOString(),
    characters,
    stories: [...hMetaList, ...chatMetaList],
    skeletons,
    rarities,
    stats: {
      characters: sortedChars.length,
      hStories: hStories.length,
      chatStories: chatStories.length,
      skeletons: skeletons.length,
      stories: hMetaList.length + chatMetaList.length
    },
    issues: []
  };
}

export function extractLibrary(root: string, progress?: (state: unknown) => void): AnyMap {
  progress?.({ phase: 'indexing', state: 'running' });
  const index = buildLibraryIndex(root);
  const dest = localLibraryFile(root, 'index.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const content = JSON.stringify(index);
  fs.writeFileSync(tmp, content);
  try { fs.renameSync(tmp, dest); } catch { fs.writeFileSync(dest, content); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  progress?.({ phase: 'done', state: 'running', targets: index.characters.length, checked: index.characters.length });
  return index;
}
