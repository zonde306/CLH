import { BGM_TABLE, CATEGORY_LABELS, GAME_ID, SLOT_FIELDS } from './constants.ts';

export type SlotEntry = [number, number, number] | null; // [actorTableIdx, faceIdx|-1, flip] | null

export interface StoryNodeDoc {
  id: string;
  s: string;          // speaker name ('' for narration)
  t: string;          // text
  m: 'say' | 'narration';
  v: number;          // index into doc.voices, -1 none
  bg: number;         // index into doc.bgs, -1 none
  bgm: number;        // index into BGM_TABLE, -1 none
  slots: SlotEntry[]; // 5 slots: LeftSide, Left, Mid, Right, RightSide
  sp: number;         // speaker slot index (0..4) or -1 for narration
  shake?: number;
  next: number[];     // next node indices in nodes array
  c?: string[];       // choice labels when branching
}

export interface StoryActorDoc {
  n: string;          // name
  p: string;          // portrait filename (hd/icons/role/vdrawing/<p>)
  f: string[];        // face filenames (hd/icons/role/face/<f>)
  x: number;          // FacePosX
  y: number;          // FacePosY
}

export interface StoryDoc {
  version: 1;
  game: string;
  id: string;
  name: string;
  title: string;
  category: string;
  categoryLabel: string;
  language: 'ja' | 'zh';
  tags: string[];
  character: string;
  characters: string[];
  bgs: string[];
  voices: string[];
  actors: StoryActorDoc[];
  nodes: StoryNodeDoc[];
}

export interface StoryMeta {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  tags: string[];
  dialogue: number;
  voiceTotal: number;
  voiceSaved: number;
  file: string;
  downloaded: boolean;
  complete: boolean;
  builtIn: boolean;
  character: string;
  characters: string[];
  language: 'ja' | 'zh';
}

export interface HeroBrief {
  id: string;
  heroId: number;
  name: string;
  portraitFile: string;
}

export interface CompileCtx {
  heroes: HeroBrief[];
  voiceSet: Set<string>;
}

export function storyFileId(raw: string): string {
  return String(raw).toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

function detectLang(text: string): 'ja' | 'zh' {
  const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
  return kana >= 10 ? 'ja' : 'zh';
}

export function classifyStory(name: string): { category: string; heroId?: number; episode?: string } {
  let m: RegExpMatchArray | null;
  if (name === 'prologue' || /^c\d+s/.test(name)) return { category: 'main' };
  if ((m = name.match(/^hero_h0*(\d+)$/))) return { category: 'hero-voice-text', heroId: Number(m[1]) };
  if ((m = name.match(/^hero_(\d+)$/))) return { category: 'hero-line', heroId: Number(m[1]) };
  if ((m = name.match(/^chs(\d+)e(.+)$/))) return { category: 'char-story', heroId: Number(m[1]), episode: m[2] };
  return { category: 'side' };
}

function parseParams(raw: string): Array<string | number> {
  const out: Array<string | number> = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(-?\d+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m[3] !== undefined) out.push(Number(m[3]));
    else out.push((m[1] ?? m[2] ?? '').replace(/\\"/g, '"').replace(/\\'/g, "'"));
  }
  return out;
}

function prettyTitle(name: string, fields: any, categoryLabel: string): string {
  let m: RegExpMatchArray | null;
  if (name === 'prologue') return '序章 · 序幕';
  if ((m = name.match(/^c(\d+)s(\d+)e(\d+)l(\d+)$/))) {
    const base = Number(m[1]) === 0 && Number(m[2]) === 0 ? '序章' : `第${m[1]}幕`;
    return `${base} ${m[2]}-${m[3]}${Number(m[4]) > 0 ? '·' + m[4] : ''}`;
  }
  const title = cleanText(fields?.Title);
  if (title && !/^\d+(\s+\d+|\s*-\s*\d+)*$/.test(title) && !/^Act\s+\d+/i.test(title) && !/^多/.test(title)) {
    return title;
  }
  const short = name.replace(/l(\d+)$/, (_s, n) => Number(n) > 0 ? `·${n}` : '');
  return `${categoryLabel} ${short}`;
}

export interface CompiledResult {
  doc: StoryDoc;
  meta: StoryMeta;
  bgFiles: string[];      // remote scene pictures referenced by ChangeBg or Locations in spoken flow
  portraitFiles: string[]; // portrait basenames shown on stage
  faceFiles: string[];    // face basenames used by UseFace
  voicePaths: string[];   // voice cocos paths without extension
}

export function compileStory(name: string, assets: any, ctx: CompileCtx): CompiledResult | null {
  const convs = assets?.Conversations;
  if (!Array.isArray(convs) || !convs.length || !Array.isArray(convs[0].DialogNodes)) return null;
  const dialogNodes: any[] = convs[0].DialogNodes;
  const byId = new Map<any, any>();
  for (const d of dialogNodes) if (d && d.ID !== undefined && !byId.has(d.ID)) byId.set(d.ID, d);
  const root = dialogNodes.find(d => d?.IsRoot === true) || dialogNodes[0];
  if (!root) return null;

  // Order reachable graph nodes via DFS following OutgoingLinks.
  const ordered: any[] = [];
  const visited = new Set<any>();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node || visited.has(node.ID)) continue;
    visited.add(node.ID);
    ordered.push(node);
    const links: any[] = Array.isArray(node.OutgoingLinks) ? node.OutgoingLinks : [];
    for (let i = links.length - 1; i >= 0; i--) {
      const target = byId.get(links[i]);
      if (target && !visited.has(target.ID)) stack.push(target);
    }
  }
  // Include any stray non-empty nodes not reachable from root so text is never lost.
  for (const d of dialogNodes) {
    if (d && !visited.has(d.ID) && cleanText(d.Fields?.Dialogue_Text)) {
      visited.add(d.ID);
      ordered.push(d);
    }
  }

  const actorById = new Map<number, any>();
  for (const a of assets.Actors || []) {
    if (a && a.ID !== undefined && !actorById.has(Number(a.ID))) actorById.set(Number(a.ID), a);
  }
  const locPicById = new Map<number, string>();
  for (const l of assets.Locations || []) {
    const pic = l?.Fields?.Pictures?.[0];
    if (l && l.ID !== undefined && pic) locPicById.set(Number(l.ID), String(pic));
  }

  const heroById = new Map<string, HeroBrief>(ctx.heroes.map(h => [h.id, h]));
  const heroIds = new Set(ctx.heroes.map(h => Number(h.heroId)));
  const portraitToHero = new Map<string, string>();
  for (const h of ctx.heroes) if (h.portraitFile) portraitToHero.set(h.portraitFile, h.id);

  const heroOfActor = (aid: number): string | null => {
    const a = actorById.get(aid);
    const pic: string = a?.Fields?.Pictures?.[0] || '';
    if (!pic) return null;
    if (portraitToHero.has(pic)) return portraitToHero.get(pic)!;
    const m = pic.match(/_(\d+)\.png$/i);
    if (m && heroIds.has(Number(m[1]))) return String(Number(m[1]));
    return null;
  };

  const isHeroFile = name.startsWith('hero_');

  const bgs: string[] = [];
  const bgIndex = (file: string): number => {
    const idx = bgs.indexOf(file);
    return idx >= 0 ? idx : (bgs.push(file) - 1);
  };
  const voices: string[] = [];
  const voiceIndex = (p: string): number => {
    const idx = voices.indexOf(p);
    return idx >= 0 ? idx : (voices.push(p) - 1);
  };
  const actorsDoc: StoryActorDoc[] = [];
  const actorIndexOf = (aid: number): number => {
    for (let i = 0; i < actorsDoc.length; i++) if ((actorsDoc[i] as any).aid === aid) return i;
    const raw = actorById.get(aid)?.Fields || {};
    const faces: string[] = Array.isArray(raw.FaceFiles) ? raw.FaceFiles.map(String) : [];
    const entry: StoryActorDoc = {
      n: String(raw.Name || ''),
      p: String(raw.Pictures?.[0] || ''),
      f: faces.slice(),
      x: Number(raw.FacePosX || 0),
      y: Number(raw.FacePosY || 0),
    };
    (entry as any).aid = aid;
    return actorsDoc.push(entry) - 1;
  };

  const usedBgs = new Set<string>();
  const usedPortraits = new Set<string>();
  const usedFaces = new Set<string>();
  const usedVoices = new Set<string>();
  const speakingHeroIds = new Set<string>();

  interface MidNode { raw: any; doc: StoryNodeDoc }
  const compiled: MidNode[] = [];
  let curBg = '';
  let curBgm = -1;

  for (const raw of ordered) {
    const f = raw.Fields || {};
    const text = cleanText(f.Dialogue_Text);
    const speakerId = Number(f.Actor);
    const rawSpeaker = actorById.get(speakerId)?.Fields?.Name || '';

    // Compute slots for this dialogue line (official playDialog resets actors each line).
    const slots: SlotEntry[] = [null, null, null, null, null];
    for (let s = 0; s < 5; s++) {
      let aid = Number(f[SLOT_FIELDS[s]]);
      if (isHeroFile && s === 2 && speakerId > 0) aid = speakerId; // official hero_ override: Mid = speaker
      if (aid > 0 && actorById.has(aid) && (actorById.get(aid)?.Fields?.Pictures?.[0])) {
        slots[s] = [actorIndexOf(aid), -1, 0];
      }
    }

    const us: string = String(raw.UserScript || '');
    let shake = 0;
    const slotFaceByFile = (s: number, faceFile: string) => {
      const entry = slots[s];
      if (!entry) return;
      const actor = actorsDoc[entry[0]];
      let fi = actor.f.indexOf(faceFile);
      if (fi < 0) { actor.f.push(faceFile); fi = actor.f.length - 1; }
      entry[1] = fi;
    };

    for (const lineRaw of us.split(/\r?\n/)) {
      const line = lineRaw.trim();
      if (!line) continue;
      const m = line.match(/^(?:DialogLayer:)?([A-Za-z0-9_]+)\((.*)\)$/);
      if (!m) continue;
      const cmd = m[1], args = parseParams(m[2]);
      const pos = Number(args[0]);
      switch (cmd) {
        case 'ChangeBg': {
          const pic = locPicById.get(Number(args[0]));
          if (pic) curBg = pic;
          break;
        }
        case 'ChangeBgMusic': {
          const idx = Number(args[0]);
          curBgm = idx >= 0 && idx < BGM_TABLE.length ? idx : -1;
          break;
        }
        case 'StopBgMusic':
          curBgm = -1;
          break;
        case 'UseFace': {
          if (pos >= 0 && pos < 5 && slots[pos]) {
            const faceActorId = Number(args[1]);
            const faceIdx = Number(args[2]);
            let faceList: string[] = actorById.get(faceActorId)?.Fields?.FaceFiles || [];
            // Prefer face from the actor currently shown in that slot if it exists there.
            const slotActorId = (actorsDoc[slots[pos]![0]] as any).aid as number;
            const slotFaceList: string[] = actorById.get(slotActorId)?.Fields?.FaceFiles || [];
            const chosenFromSlot = slotFaceList[faceIdx];
            if (chosenFromSlot) faceList = slotFaceList;
            const faceName = faceList[faceIdx];
            if (faceName) slotFaceByFile(pos, String(faceName));
          }
          break;
        }
        case 'ActorFlipMode':
          if (pos >= 0 && pos < 5 && slots[pos]) slots[pos]![2] = Number(args[1]) === 1 ? 1 : 0;
          break;
        case 'ActorShake':
        case 'BgShake':
          shake = 1;
          break;
        default:
          break;
      }
    }

    if (!text && !shake) continue; // pure stage-direction lines: state already applied to next spoken line
    // Note: bg/bgm changes from pure stage-direction lines carry via curBg/curBgm above.

    let voiceCpath = '';
    if (!isHeroFile && !name.startsWith('hero') && name.indexOf('e') >= 0) {
      const audioFiles = cleanText(f.Audio_Files);
      if (!audioFiles) {
        const prefix = name.slice(0, name.indexOf('e'));
        const cand = `voice/jp1/${prefix}/${name}j${String(raw.ID).padStart(3, '0')}`;
        if (ctx.voiceSet.has(cand)) voiceCpath = cand;
      }
    }

    const isNarration = rawSpeaker === '旁白' || !rawSpeaker || speakerId <= 0;
    if (!isNarration) {
      const hid = heroOfActor(speakerId);
      if (hid) speakingHeroIds.add(hid);
    }
    const speakerSlot = slots.findIndex(s => !!s && (actorsDoc[s[0]] as any).aid === speakerId);

    const docNode: StoryNodeDoc = {
      id: String(raw.ID),
      s: isNarration ? '' : rawSpeaker,
      t: text || (shake ? '……' : ''),
      m: isNarration ? 'narration' : 'say',
      v: voiceCpath ? voiceIndex(voiceCpath) : -1,
      bg: curBg ? bgIndex(curBg) : -1,
      bgm: curBgm,
      slots,
      sp: speakerSlot,
      next: [],
    };
    if (shake) docNode.shake = 1;
    compiled.push({ raw, doc: docNode });
    if (curBg) usedBgs.add(curBg);
    if (voiceCpath) usedVoices.add(voiceCpath);
    for (const s of slots) {
      if (!s) continue;
      const actor = actorsDoc[s[0]];
      if (actor.p) usedPortraits.add(actor.p);
      if (s[1] >= 0 && actor.f[s[1]]) usedFaces.add(actor.f[s[1]]);
    }
  }

  if (!compiled.length) return null;
  const compiledIndexByRawId = new Map<string, number>();
  compiled.forEach((c, i) => compiledIndexByRawId.set(String(c.raw.ID), i));

  for (let i = 0; i < compiled.length; i++) {
    const links: any[] = Array.isArray(compiled[i].raw.OutgoingLinks) ? compiled[i].raw.OutgoingLinks : [];
    const mappedNext: number[] = [];
    for (const lid of links) {
      const targetIdx = compiledIndexByRawId.get(String(lid));
      if (targetIdx !== undefined && targetIdx !== i && !mappedNext.includes(targetIdx)) mappedNext.push(targetIdx);
    }
    compiled[i].doc.next = mappedNext;
    if (mappedNext.length > 1) {
      compiled[i].doc.c = mappedNext.map(ni => {
        const target = compiled[ni].raw.Fields || {};
        return cleanText(target.Menu_Text || target.Dialogue_Text).slice(0, 40) || '继续';
      });
    }
  }

  // Filename-derived hero links.
  const cls = classifyStory(name);
  const characters = new Set<string>(speakingHeroIds);
  if (cls.heroId && heroById.has(String(cls.heroId))) characters.add(String(cls.heroId));
  const charList = Array.from(characters).filter(id => heroById.has(id));
  const primary = charList[0] || 'main';

  const { category, categoryLabel } = { category: cls.category, categoryLabel: CATEGORY_LABELS[cls.category as keyof typeof CATEGORY_LABELS] };
  const language = detectLang(compiled.map(c => c.doc.t).join('\n'));
  let title = prettyTitle(name, convs[0].Fields, categoryLabel);
  const heroBrief = cls.heroId ? heroById.get(String(cls.heroId)) : undefined;
  if (category === 'hero-line' && heroBrief) title = `${heroBrief.name} · 角色短句`;
  else if (category === 'hero-voice-text' && heroBrief) title = `${heroBrief.name} · 角色心声`;
  else if (category === 'char-story' && heroBrief) {
    const ep = cls.episode ? cls.episode.replace(/l(\d+)$/, (_s, n) => Number(n) > 0 ? `·${n}` : '') : '';
    title = `${heroBrief.name} · 角色章节${ep ? ' ' + ep : ''}`;
  }

  const tags = ['内置', language === 'ja' ? '日文' : '中文未译'];
  if (usedVoices.size) tags.push('配音');
  else tags.push('无配音');

  const voiceTotal = compiled.filter(c => c.doc.v >= 0).length;
  const id = storyFileId(name);
  const doc: StoryDoc = {
    version: 1, game: GAME_ID, id, name, title, category, categoryLabel, language, tags,
    character: primary, characters: charList,
    bgs, voices, actors: actorsDoc.map(({ n, p, f, x, y }) => ({ n, p, f, x, y })),
    nodes: compiled.map(c => c.doc),
  };
  const meta: StoryMeta = {
    id, title, category, categoryLabel, tags,
    dialogue: doc.nodes.length, voiceTotal, voiceSaved: 0,
    file: `stories/${id}.json`, downloaded: true, complete: true, builtIn: true,
    character: primary, characters: charList, language,
  };
  return { doc, meta, bgFiles: Array.from(usedBgs), portraitFiles: Array.from(usedPortraits), faceFiles: Array.from(usedFaces), voicePaths: Array.from(usedVoices) };
}

/** Compile likedialog pure-text stories into chunked narration with character standing portrait. */
export function compileLikeStory(hero: HeroBrief & { portraitFile: string }, title: string, text: string, unlockLv: number): CompiledResult | null {
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n').map(s => s.trim()).filter(Boolean);
  if (!paragraphs.length) return null;
  const chunks: string[] = [];
  let buf = '';
  for (const p of paragraphs) {
    if (buf && (buf.length + p.length + 1 > 220)) { chunks.push(buf); buf = p; }
    else buf = buf ? `${buf}\n${p}` : p;
  }
  if (buf) chunks.push(buf);

  const actors: StoryActorDoc[] = [{ n: hero.name, p: hero.portraitFile, f: [], x: 0, y: 0 }];
  const nodes: StoryNodeDoc[] = chunks.map((chunk, i) => ({
    id: String(i + 1), s: '', t: chunk, m: 'narration', v: -1, bg: -1, bgm: -1,
    slots: [null, null, [0, -1, 0], null, null], sp: -1,
    next: i + 1 < chunks.length ? [i + 1] : [],
  }));
  const id = `like-${hero.id}-${unlockLv}`;
  const category = 'like', categoryLabel = CATEGORY_LABELS.like;
  const doc: StoryDoc = {
    version: 1, game: GAME_ID, id, name: id, title, category, categoryLabel,
    language: detectLang(text), tags: ['内置', '日文', '无配音'],
    character: hero.id, characters: [hero.id],
    bgs: [], voices: [], actors, nodes,
  };
  const meta: StoryMeta = {
    id, title, category, categoryLabel, tags: doc.tags,
    dialogue: nodes.length, voiceTotal: 0, voiceSaved: 0,
    file: `stories/${id}.json`, downloaded: true, complete: true, builtIn: true,
    character: hero.id, characters: [hero.id], language: doc.language,
  };
  return { doc, meta, bgFiles: [], portraitFiles: hero.portraitFile ? [hero.portraitFile] : [], faceFiles: [], voicePaths: [] };
}
