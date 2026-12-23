export interface StageSlot {
  chara: string;
  face: string;
  pos: string;
  x?: string;
  y?: string;
}

export interface StoryAnime {
  address: string;
  anim: number;
  loop: boolean;
  scale?: number;
}

export interface StoryStep {
  kind: 'dialogue' | 'narration';
  speaker?: string;
  text: string;
  voice?: string;
  voiceFile?: string;
  background?: string;
  bgm?: string;
  cg?: string;
  cgAddress?: string;
  anime?: StoryAnime;
  stage: StageSlot[];
}

const CMD_RE = /\[([A-Za-z][A-Za-z0-9_]*)([^\]]*)\]/g;
const ATTR_RE = /([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g;

function parseAttrs(text: string) {
  const attrs: Record<string, string> = {};
  for (const match of String(text || '').matchAll(ATTR_RE)) {
    attrs[match[1]] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function cleanText(value: string) {
  return String(value || '')
    .replace(/\[p\]/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/#user#/g, '你')
    .replace(/\r/g, '')
    .replace(/[\t ]+$/gm, '')
    .trim();
}

function bgmLabelForId(value: string | number | undefined, catalog: any) {
  const id = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(id)) return '';
  const labels: string[] = (catalog?.bgm || []).map((item: any) => String(item.label || '')).filter(Boolean);
  const direct = labels.find(label => label === String(value));
  if (direct) return direct;
  const candidates: string[] = [];
  if (id >= 100 && id <= 199) {
    const n = id - 100;
    candidates.push(`bgm${String(n).padStart(2, '0')}`);
  }
  if (id >= 1 && id <= 99) candidates.push(`bgm${String(id).padStart(2, '0')}`);
  for (const prefix of candidates) {
    const found = labels.find(label => label === prefix || label.startsWith(prefix + '_') || label.startsWith(prefix + '.'));
    if (found) return found;
  }
  return '';
}

function storyTitleFromText(text: string, fallback: string) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let title = '', chapter = '';
  for (const line of lines.slice(0, 30)) {
    if (!line.startsWith('//')) continue;
    const body = line.replace(/^\/\/+\s*/, '').trim();
    if (!body) continue;
    const titleMatch = /^(?:タイトル|題名)[：:\s　]*(.+)$/.exec(body);
    if (titleMatch) { title = titleMatch[1].trim(); continue; }
    const chapterMatch = /(\d+)\s*章(?:\s*(\d+)\s*話)?/.exec(body);
    if (!chapter && chapterMatch) {
      chapter = body.slice(0, 80);
      continue;
    }
    if (!title && !/^(魔王カリン|スクリプト|script)/i.test(body)) title = body.slice(0, 80);
  }
  return { title: title || fallback, chapter };
}

function characterIdForName(name: string, catalog: any) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  for (const role of catalog.characters || []) {
    if (role.kind !== 'character') continue;
    if (role.name === clean || (role.nameAliases || []).includes(clean)) return role.id;
  }
  return null;
}

export function parseStory(text: string, story: any, catalog?: any) {
  const lines = String(text || '').split(/\r?\n/);
  const titleInfo = storyTitleFromText(text, story.title || story.path || story.id);
  const steps: StoryStep[] = [];
  const cast = new Set<string>([...(story.characters || []), story.role].filter(Boolean));
  const stage = new Map<string, StageSlot>();
  const state = {
    background: '',
    bgm: '',
    cg: '',
    cgAddress: '',
    anime: null as StoryAnime | null,
    speaker: '',
    voice: '',
    name: '',
    current: null as StoryStep | null
  };
  let collecting: { attrs: Record<string, string>; lines: string[] } | null = null;

  const snapshot = () => [...stage.values()].map(item => ({ ...item }));

  const flush = () => {
    if (!collecting) return;
    const attrs = collecting.attrs;
    const body = cleanText(collecting.lines.join('\n'));
    collecting = null;
    if (!body) return;
    let speaker = (attrs.name || '').trim();
    if (speaker === '#user#') speaker = '你';
    if (!speaker && attrs.chara) speaker = attrs.chara;
    if (!speaker) speaker = '';
    const chara = attrs.chara || '';
    const charId = characterIdForName(chara, catalog) || characterIdForName(speaker, catalog);
    if (charId) cast.add(charId);
    const voiceRaw = (attrs.voice || '').trim();
    const voiceBase = voiceRaw ? voiceRaw.split('/').pop()!.replace(/\.wav$/i, '') : '';
    const step: StoryStep = {
      kind: speaker ? 'dialogue' : 'narration',
      text: body,
      stage: snapshot(),
      ...(speaker ? { speaker } : {}),
      ...(state.background ? { background: state.background } : {}),
      ...(state.bgm ? { bgm: state.bgm } : {}),
      ...(state.cgAddress ? { cgAddress: state.cgAddress } : {}),
      ...(state.anime ? { anime: { ...state.anime } } : {}),
      ...(voiceBase ? { voice: voiceBase } : {})
    };
    if (attrs.chara) {
      // Speaker may not have entered through chrin yet; still remember the face for stage rendering.
      const existing = stage.get(attrs.chara);
      if (existing && attrs.face) existing.face = String(attrs.face);
    }
    steps.push(step);
  };

  const applyAttrs = (command: string, attrs: Record<string, string>) => {
    if (command === 'bgstart') {
      state.background = attrs.id || '';
    } else if (command === 'bgend') {
      state.background = '';
    } else if (command === 'bgmplay') {
      state.bgm = bgmLabelForId(attrs.id, catalog);
    } else if (command === 'bgmstop') {
      state.bgm = '';
    } else if (command === 'chrin') {
      const chara = attrs.chara || '';
      if (chara) {
        stage.set(chara, {
          chara,
          face: attrs.face || '0',
          pos: attrs.pos || 'center',
          ...(attrs.x ? { x: attrs.x } : {}),
          ...(attrs.y ? { y: attrs.y } : {})
        });
        const charId = characterIdForName(chara, catalog);
        if (charId) cast.add(charId);
      }
    } else if (command === 'chrout') {
      if (attrs.chara) stage.delete(attrs.chara);
      else stage.clear();
    } else if (command === 'chraction') {
      const chara = attrs.chara || '';
      const existing = chara ? stage.get(chara) : null;
      if (existing) {
        if (attrs.face) existing.face = attrs.face;
        if (attrs.pos) existing.pos = attrs.pos;
        if (attrs.x) existing.x = attrs.x;
        if (attrs.y) existing.y = attrs.y;
      }
    } else if (command === 'cgstart') {
      const address = attrs.address || '';
      state.cgAddress = address;
    } else if (command === 'cgend') {
      state.cgAddress = '';
    } else if (command === 'animestart') {
      const address = (attrs.address || '').trim();
      if (address) {
        const anim = Number.parseInt(attrs.anim || '1', 10);
        const scale = Number.parseFloat(attrs.scale || '');
        state.anime = {
          address,
          anim: Number.isFinite(anim) ? anim : 1,
          loop: attrs.loop === '1' || attrs.loop === 'true',
          ...(Number.isFinite(scale) && scale > 0 ? { scale } : {})
        };
      }
    } else if (command === 'animeaction') {
      if (state.anime) {
        const address = (attrs.address || '').trim();
        const animText = attrs.anim ? Number.parseInt(attrs.anim, 10) : Number.NaN;
        const scale = attrs.scale ? Number.parseFloat(attrs.scale) : Number.NaN;
        if (address) state.anime.address = address;
        if (Number.isFinite(animText)) state.anime.anim = animText;
        if (attrs.loop) state.anime.loop = attrs.loop === '1' || attrs.loop === 'true';
        if (Number.isFinite(scale) && scale > 0) state.anime.scale = scale;
      }
    } else if (command === 'animeend') {
      state.anime = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (collecting) {
      // Dialogue text continues until a line contains [p]; commands inside text are ignored.
      const end = line.indexOf('[p]');
      if (end >= 0) {
        const before = line.slice(0, end);
        if (before.trim()) collecting.lines.push(before);
        flush();
        const rest = line.slice(end + 3);
        if (rest.trim()) {
          // Rare: another command on the same line after [p].
          for (const match of rest.matchAll(CMD_RE)) applyAttrs(match[1], parseAttrs(match[2]));
        }
      } else {
        collecting.lines.push(line);
      }
      continue;
    }
    if (!line.trim() || line.trim().startsWith('//')) continue;
    const trimmed = line.trim();
    // Find commands; text after a textcmd is dialogue content.
    const matches = [...trimmed.matchAll(CMD_RE)];
    if (!matches.length) continue;
    const textcmd = matches.find(match => match[1] === 'textcmd');
    if (textcmd) {
      const attrs = parseAttrs(textcmd[2]);
      const after = trimmed.slice((textcmd.index || 0) + textcmd[0].length);
      collecting = { attrs, lines: [] };
      const end = after.indexOf('[p]');
      if (end >= 0) {
        if (after.slice(0, end).trim()) collecting.lines.push(after.slice(0, end));
        flush();
      } else if (after.trim()) collecting.lines.push(after);
      continue;
    }
    for (const match of matches) applyAttrs(match[1], parseAttrs(match[2]));
  }
  flush();

  return {
    format: 'maokarinx-story',
    formatVersion: 1,
    id: story.id,
    path: story.path,
    title: story.title || titleInfo.title || story.id,
    storyTitle: titleInfo.title || story.title || '',
    chapter: titleInfo.chapter,
    category: story.category,
    categoryLabel: story.categoryLabel,
    cast: [...cast],
    steps,
    dialogue: steps.filter(step => step.kind === 'dialogue').length,
    voiceTotal: steps.filter(step => step.voice).length
  };
}

export function storyCgAddresses(story: any): string[] {
  return [...new Set<string>((story.steps || []).map((step: any) => String(step.cgAddress || '')).filter(Boolean))];
}

export function storyAnimeAddresses(story: any): string[] {
  return [...new Set<string>((story.steps || []).map((step: any) => String(step.anime?.address || '')).filter(Boolean))];
}

export function storyVoiceNames(story: any): string[] {
  return [...new Set<string>((story.steps || []).map((step: any) => String(step.voice || '')).filter(Boolean))];
}

export function storyBackgroundIds(story: any): string[] {
  return [...new Set<string>((story.steps || []).map((step: any) => String(step.background || '')).filter(Boolean))];
}

export function storyBgmLabels(story: any): string[] {
  return [...new Set<string>((story.steps || []).map((step: any) => String(step.bgm || '')).filter(Boolean))];
}
