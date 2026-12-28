import { AVGC_BUNDLE, AVGC_IMAGE_ASSET } from './config.ts';
import type { TableRow } from './tables.ts';

export interface StoryActor { pos: number; u: string }
export interface StoryCg { kind: 'spine' | 'image'; u: string; anims: string[] }
export interface StoryStep {
  speaker: string;
  text: string;
  bg: string;
  bgm: string;
  sound: string;
  se: string[];
  actors: StoryActor[];
  cg: StoryCg | null;
  shake: boolean;
}

export interface StoryMeta {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  character: string;
  characters: string[];
  tags: string[];
  downloaded: boolean;
  complete: boolean;
  builtIn: boolean;
  file: string;
  dialogue: number;
  count: number;
  r18?: string;
  level?: string;
}

export interface StoryDoc extends StoryMeta {
  headId: string;
  steps: StoryStep[];
}

export interface StoryCompileSource {
  table(name: string): TableRow[];
  i2(key: string, fallback?: string): string;
  hasAsset(assetPath: string): boolean;
  hasBundle(stem: string): boolean;
}

const PROTAGONIST = 'オペレーター';
const SLOT_KEYS = ['1', '2', '3'] as const;
type SlotKey = (typeof SLOT_KEYS)[number];

export function cleanStoryText(raw: string): string {
  return String(raw || '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\{name\}/g, PROTAGONIST)
    .trim();
}

function mapBgmId(raw: string): string {
  const v = String(raw || '').trim();
  if (!v || v === '0') return '';
  if (v === 'bgBGM') return 'GameBgm';
  if (v === 'bgmGuild') return 'GameBgm01';
  return v;
}

function mapBgId(raw: string): string | null {
  const v = String(raw || '').trim();
  if (!v || v === '0') return null;
  return `avgbg:${v}`;
}

function preferredSlot(pos: string): SlotKey | null {
  if (pos === '1' || pos === '4') return '1';
  if (pos === '3' || pos === '6') return '3';
  if (pos === '2') return '2';
  return null;
}

function resolveCg(row: TableRow, src: StoryCompileSource): StoryCg | null {
  const id = String(row.CGResourceID || '').trim();
  if (!id || id === '0') return null;
  const anims = String(row.CGAnimName || '').split(',').map(s => s.trim()).filter(Boolean);
  const spineExists = src.hasBundle(AVGC_BUNDLE(id));
  // AVGCG/<id>.png 实测是黑底局部条带/遮罩贴图；真正的剧情 CG 由 Prefabs/AVGCG 引用 Spine（spines/avgcg_<id>）渲染，无 Spine 包的极少数转场行保持上一段 CG。
  if (spineExists) return { kind: 'spine', u: `avgcg:${id}`, anims };
  return null;
}

function resolveSpeaker(row: TableRow, src: StoryCompileSource, figureName: Map<string, string>): string {
  const ns = String(row.NameStr || '').trim();
  if (ns) {
    const t = src.i2(ns, '');
    if (t) return t;
  }
  const ch = String(row.CharacterID || '').trim();
  if (ch && ch !== '0') {
    const n = figureName.get(ch) || '';
    if (n) return n;
  }
  return row.DialogType === '2' ? '' : PROTAGONIST;
}

interface ChainInfo {
  headId: string;
  rows: TableRow[];
  explicit: 'friendship' | 'r18' | 'event' | null;
  metaRow?: TableRow;
}

export function compileStories(src: StoryCompileSource): { metas: StoryMeta[]; docs: Map<string, StoryDoc>; charStoryIds: Record<string, string[]> } {
  const rows = src.table('AVGStory');
  const byId = new Map<string, TableRow>();
  for (const r of rows) byId.set(r.Id, r);
  const nexts = new Set<string>();
  for (const r of rows) {
    const n = String(r.NextDialogID || '').trim();
    if (n && n !== '0' && byId.has(n)) nexts.add(n);
  }

  let fc: TableRow[] = [];
  let ec: TableRow[] = [];
  try { fc = src.table('FriendshipChapter'); } catch { fc = []; }
  try { ec = src.table('EventStoryConfig'); } catch { ec = []; }
  const fcByHead = new Map(fc.map(r => [String(r.Chapter), r]));
  const ecByHead = new Map(ec.map(r => [String(r.Chapter), r]));

  const explicitHeads = [...new Set([...fcByHead.keys(), ...ecByHead.keys()])].sort((a, b) => Number(a) - Number(b));
  const rootHeads = rows.filter(r => !nexts.has(r.Id)).map(r => r.Id).sort((a, b) => Number(a) - Number(b));

  const walk = (head: string): TableRow[] => {
    const seq: TableRow[] = [];
    const local = new Set<string>();
    let cur = head;
    while (cur && cur !== '0' && byId.has(cur) && !local.has(cur)) {
      local.add(cur);
      const r = byId.get(cur)!;
      seq.push(r);
      cur = String(r.NextDialogID || '').trim();
    }
    return seq;
  };

  const chains: ChainInfo[] = [];
  for (const h of explicitHeads) {
    const seq = walk(h);
    if (!seq.length) continue;
    let kind: ChainInfo['explicit'] = 'event';
    if (fcByHead.has(h)) {
      kind = String(fcByHead.get(h)!.R18) === '1' ? 'r18' : 'friendship';
    }
    chains.push({ headId: h, rows: seq, explicit: kind, metaRow: fcByHead.get(h) || ecByHead.get(h) });
  }
  const claimed = new Set(explicitHeads);
  for (const h of rootHeads) {
    if (claimed.has(h)) continue;
    const seq = walk(h);
    // 跳过测试脚本与开发者短桩（含 1 号中文测试链、CG 测试桩等）：真实剧情都有 >=5 句日文且 >=80 字
    const jpTexts = seq.map(r => String(r.Text_jp || '').trim()).filter(Boolean);
    const jpChars = jpTexts.join('').length;
    if (seq.length < 4 || jpTexts.length < 5 || jpChars < 80) continue;
    if (jpTexts.some(t => t.includes('这是一句旁白') || t.includes('准备开始CG'))) continue;
    chains.push({ headId: h, rows: seq, explicit: null });
  }

  const figureName = new Map<string, string>();
  const figToChar = new Map<string, string>();
  for (const f of src.table('FigureAsset')) {
    const nm = src.i2(String(f.Name || ''), '');
    if (nm) figureName.set(String(f.Id), nm);
    const ckey = String(f.Name || '').replace(/^CharacterName/, '');
    if (ckey && /^(?:10\d\d|20\d\d)$/.test(ckey)) figToChar.set(String(f.Id), ckey);
  }

  const metas: StoryMeta[] = [];
  const docs = new Map<string, StoryDoc>();
  const charStoryIds: Record<string, string[]> = {};
  const mainChains = chains.filter(c => c.explicit === null).sort((a, b) => Number(a.headId) - Number(b.headId));

  for (const ch of chains) {
    const slots: Record<SlotKey, string> = { '1': '', '2': '', '3': '' };
    let bg = '';
    const pendingSe: string[] = [];
    let pendingShake = false;
    let bgm = '';
    let sound = '';
    let cg: StoryCg | null = null;
    const steps: StoryStep[] = [];
    const participants = new Set<string>();
    const firstJp: string[] = [];

    const removeFigure = (fig: string) => {
      for (const k of SLOT_KEYS) if (slots[k] === fig) slots[k] = '';
    };
    const placeFigure = (fig: string, posStr: string) => {
      const prev = preferredSlot(posStr);
      let existing: SlotKey | null = null;
      for (const k of SLOT_KEYS) if (slots[k] === fig) existing = k;
      const target: SlotKey = existing || prev || '2';
      if (slots[target] && slots[target] !== fig) {
        const free = SLOT_KEYS.find(k => !slots[k] || slots[k] === fig);
        if (free) slots[free] = fig;
        slots[target] = fig;
      } else {
        slots[target] = fig;
      }
    };

    for (const row of ch.rows) {
      const dt = String(row.DialogType || '').trim();
      const chId = String(row.CharacterID || '').trim();
      const ct = String(row.CharacterTransform || '').trim();
      const pos = String(row.Position || '').trim();

      const nb = mapBgId(row.StoryBackgroundID);
      if (nb !== null) bg = nb;
      const rawBgm = String(row.BgmID || '').trim();
      if (rawBgm) bgm = mapBgmId(rawBgm);
      const rawSnd = String(row.SoundID || '').trim();
      if (rawSnd) sound = rawSnd === '0' ? '' : rawSnd;

      if (chId && chId !== '0') {
        const ckey = figToChar.get(chId);
        if (ckey) participants.add(ckey);
        if (ct === '2') removeFigure(chId);
        else if (ct === '1') placeFigure(chId, pos);
        else if (dt === '1') {
          const onStage = SLOT_KEYS.some(k => slots[k] === chId);
          if (!onStage && !cg) {
            const p = preferredSlot(pos) || '2';
            const free = SLOT_KEYS.find(k => !slots[k]) || p;
            const target = slots[p] ? free : p;
            slots[target] = chId;
          }
        }
      }

      const rawCg = String(row.CGResourceID || '').trim();
      if (rawCg === '0') cg = null;
      else if (rawCg) {
        const nextCg = resolveCg(row, src);
        if (nextCg) cg = nextCg;
      }

      const seRaw = String(row.Se || '').trim();
      if (seRaw && seRaw !== '0') pendingSe.push(seRaw);
      if (row.ShakeType && row.ShakeType !== '0') pendingShake = true;

      const jp = cleanStoryText(row.Text_jp);
      if (!jp) continue;
      if (firstJp.length < 3) firstJp.push(jp);
      const actors: StoryActor[] = [];
      for (const k of SLOT_KEYS) if (slots[k] && !cg) actors.push({ pos: Number(k), u: `figure:${slots[k]}` });
      steps.push({
        speaker: resolveSpeaker(row, src, figureName),
        text: jp,
        bg,
        bgm,
        sound,
        se: pendingSe.splice(0, 4),
        actors,
        cg,
        shake: pendingShake,
      });
      pendingShake = false;
    }

    if (!steps.length) continue;

    const id = `s-${ch.headId}`;
    let title = '';
    let category = 'main';
    let categoryLabel = '主线剧情';
    let character = '';
    let tags = ['内置'];
    const extra: Partial<StoryMeta> = {};

    if (ch.explicit === 'friendship' || ch.explicit === 'r18') {
      const f = ch.metaRow!;
      const c = String(f.Character || '');
      const inferred = (String(f.Title || '').match(/Friendship_(\d+)_/) || [])[1] || participants.values().next().value || '';
      character = c && c !== '0' ? c : inferred;
      const chars = character ? [character] : [...participants].sort();
      category = ch.explicit;
      categoryLabel = ch.explicit === 'r18' ? '好感剧情（R18）' : '好感剧情';
      title = src.i2(String(f.Title || ''), '') || `${categoryLabel} ${ch.headId}`;
      tags = ch.explicit === 'r18' ? ['内置', '成人'] : ['内置'];
      if (ch.explicit === 'r18') extra.r18 = '1';
      if (f.Level) extra.level = String(f.Level);
      const doc: StoryDoc = {
        ...baseMeta(id, title, category, categoryLabel, character, chars, tags, steps.length), ...extra, headId: ch.headId, steps,
      };
      metas.push(stripDoc(doc));
      docs.set(id, doc);
      for (const cid of chars) {
        if (!charStoryIds[cid]) charStoryIds[cid] = [];
        charStoryIds[cid].push(id);
      }
      continue;
    }
    if (ch.explicit === 'event') {
      const e = ch.metaRow!;
      category = 'event';
      categoryLabel = '活动剧情';
      title = src.i2(String(e.Title || ''), '') || `活动剧情 ${e.EventId || ch.headId}`;
    } else {
      const idx = mainChains.indexOf(ch) + 1;
      title = `主线 ${String(idx).padStart(2, '0')} · ${(firstJp[0] || ch.headId).replace(/\n/g, ' ').slice(0, 16)}`;
    }
    const chars = [...participants].sort();
    const meta = { ...baseMeta(id, title, category, categoryLabel, character, chars, tags, steps.length), ...extra };
    const doc: StoryDoc = { ...meta, headId: ch.headId, steps };
    metas.push(meta);
    docs.set(id, doc);
    for (const cid of chars) {
      if (!charStoryIds[cid]) charStoryIds[cid] = [];
      charStoryIds[cid].push(id);
    }
  }

  metas.sort((a, b) => {
    const order: Record<string, number> = { main: 0, friendship: 1, r18: 2, event: 3 };
    const d = (order[a.category] ?? 9) - (order[b.category] ?? 9);
    return d || a.id.localeCompare(b.id);
  });
  return { metas, docs, charStoryIds };
}

function baseMeta(id: string, title: string, category: string, categoryLabel: string, character: string, characters: string[], tags: string[], n: number): StoryMeta {
  return {
    id, title, category, categoryLabel, character, characters: [...characters], tags,
    downloaded: true, complete: true, builtIn: true,
    file: `stories/${id}.json`, dialogue: n, count: n,
  };
}

function stripDoc(doc: StoryDoc): StoryMeta {
  const { headId: _h, steps: _s, ...meta } = doc;
  return { ...meta };
}
