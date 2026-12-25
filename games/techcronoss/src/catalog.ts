import { sha } from './source.ts';
import { compileStory, extractMacros, extractTweens, parseAttrs, cleanText, type MacroDef } from './story.ts';
import { filterRuntimeKeys } from './addressables.ts';

export function canonicalId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  return id === 'main' || /^ch\d{1,5}$/.test(id) ? id : null;
}

export const SCOPES = {
  all: { label: '全部资源' },
  portraits: { label: '立绘' },
  motions: { label: '动态动画' },
  cg: { label: 'CG 与回想视频' },
  stories: { label: '剧情' },
  voices: { label: '语音' },
};

export function collectionScope(scope: unknown): string {
  const s = typeof scope === 'string' && scope ? scope : 'all';
  if (!(s in SCOPES)) throw new Error('不支持的收集范围。');
  return s;
}

export function storyIdFor(key: string): string {
  return `s-${sha(key, 12)}`;
}

function categoryOf(key: string, text: string): { category: string; categoryLabel: string; isH: boolean } {
  const base = key.split('/').pop() || '';
  if (key.startsWith('Novel/Script/Episode/')) {
    const isH = /_(H\d+|EP\d*H)$/i.test(base) || /_H\d+$/.test(base) || key.includes('_H0');
    return isH ? { category: 'secret', categoryLabel: '角色回想（H）', isH: true } : { category: 'episode', categoryLabel: '角色剧情', isH: false };
  }
  if (key.startsWith('Novel/Script/Quest/')) return { category: 'main', categoryLabel: '主线剧情', isH: false };
  if (key.startsWith('Novel/Script/Legekuro/')) return { category: 'legekuro', categoryLabel: '回想场景（影像/胶片）', isH: true };
  if (key.startsWith('Novel/Script/Profile/')) return { category: 'profile', categoryLabel: '角色语音集', isH: false };
  if (text.includes('[Title ')) return { category: 'main', categoryLabel: '主线剧情', isH: false };
  return { category: 'event', categoryLabel: '活动及其他剧情', isH: false };
}

export interface BuildInput {
  keysMap: Record<string, string[]>;
  scripts: Record<string, string>;
  soundRows: Record<string, { type: string; sheet: string; cue: string; path: string; comment: string }>;
  bankUrls?: Record<string, string>;
  movies?: Record<string, string>;
}

export function buildCatalogFiles(input: BuildInput, onProgress?: (msg: string) => void) {
  const { scripts, soundRows, bankUrls = {} } = input;
  const runtimeKeys = filterRuntimeKeys(input.keysMap);
  const soundsCompact: Record<string, [string, string, string, string, string?]> = {};
  const soundsType: Record<string, { type: string }> = {};
  for (const [tag, r] of Object.entries(soundRows)) {
    if (!r.path || !r.cue) continue;
    const bank = r.path.split('/').pop() || r.cue;
    soundsCompact[tag] = [r.path, r.cue, r.type, r.comment || '', bankUrls[bank] || ''];
    soundsType[tag] = { type: r.type };
  }

  const macros: Record<string, MacroDef> = {};
  const tweens: Record<string, Record<string, string>> = {};
  for (const [k, txt] of Object.entries(scripts)) {
    if (k.includes('subscript') || k.startsWith('Novel/Script/Common/')) {
      Object.assign(macros, extractMacros(txt));
      Object.assign(tweens, extractTweens(txt));
    }
  }

  // Build stem -> portrait/ac spine keys and stem -> HS spine keys
  const stByStem = new Map<string, string>();
  const acByStem = new Map<string, string>();
  const hsByUnit = new Map<string, string>();
  for (const k of Object.keys(runtimeKeys)) {
    let m = /^Character\/st\/st_([a-z0-9_]+_mc)\/st_[a-z0-9_]+_mc\.skel$/.exec(k);
    if (m && !m[1].includes(' ')) { stByStem.set(m[1].slice(0, -3), k); continue; }
    m = /^Character\/ac\/ac_([a-z0-9_]+_ac)\/ac_[a-z0-9_]+\.skel$/.exec(k);
    if (m) acByStem.set(m[1].slice(0, -3), k);
    m = /^Character\/hs\/hs_([a-z0-9_]+)\/hs_[a-z0-9_]+\.skel$/.exec(k);
    if (m) hsByUnit.set(m[1], k);
  }

  // Character names / nicknames frequency by Path (e.g. amaterasu_aya_2025_01_mc)
  const nameCounts = new Map<string, Map<string, number>>();
  const nickCounts = new Map<string, Map<string, number>>();
  const bump = (map: Map<string, Map<string, number>>, k: string, v: string) => {
    if (!v || v === '　') return;
    let sub = map.get(k);
    if (!sub) { sub = new Map(); map.set(k, sub); }
    sub.set(v, (sub.get(v) || 0) + 1);
  };
  const characterPaths = new Map<string, Set<string>>(); // scriptKey -> Set of stems appearing in it
  for (const [k, txt] of Object.entries(scripts)) {
    const stems = new Set<string>();
    for (const m of txt.matchAll(/\[(?:Character|Item)\s+([^\]]+)\]/g)) {
      const a = parseAttrs(m[1]);
      if (m[0].startsWith('[Character') && a.Path && a.Path !== 'none') {
        const stem = a.Path.replace(/_(mc|ac)$/, '');
        stems.add(stem);
        const nm = (a.Name || '').trim();
        if (nm && nm !== '（ナレーション）' && nm !== 'ナレーション' && nm !== '選択肢') {
          bump(nameCounts, a.Path, nm);
          if (a.Nickname) bump(nickCounts, a.Path, a.Nickname);
        }
      } else if (m[0].startsWith('[Item') && a.Type === 'Assist2D' && a.Path) {
        stems.add(a.Path.replace(/_(mc|ac)$/, ''));
      }
    }
    characterPaths.set(k, stems);
  }

  const bestCountVal = (m?: Map<string, number>): string => {
    if (!m) return '';
    let best = '', cnt = -1;
    for (const [v, c] of m) if (c > cnt) { best = v; cnt = c; }
    return best;
  };

  const stemSet = new Set<string>([...stByStem.keys(), ...acByStem.keys()]);
  const stems = [...stemSet].sort();
  const idByStem = new Map<string, string>();
  const charNameToIds = new Map<string, string[]>();
  const skeletons: any[] = [];
  const characters: any[] = [];

  stems.forEach((stem, idx) => {
    const id = `ch${String(idx + 1).padStart(3, '0')}`;
    idByStem.set(stem, id);
    const unit = `${stem}_mc`;
    const nm = bestCountVal(nameCounts.get(unit)) || bestCountVal(nameCounts.get(`${stem}_ac`)) || '';
    for (const cand of [nm, nm.split('（')[0].trim()]) {
      if (!cand || cand.length < 2) continue;
      const arr = charNameToIds.get(cand) || [];
      arr.push(id);
      charNameToIds.set(cand, arr);
    }
    const name = bestCountVal(nameCounts.get(unit)) || bestCountVal(nameCounts.get(`${stem}_ac`)) || stem;
    const nickname = bestCountVal(nickCounts.get(unit)) || '';
    const stKey = stByStem.get(stem);
    const acKey = acByStem.get(stem);
    const portraitModelId = stKey ? `p_${stem}` : `p_ac_${stem}`;
    if (stKey) {
      skeletons.push({ id: portraitModelId, character: id, kind: 'portrait', label: '立绘', file: stKey, spineKey: stKey, defaultAnimation: 'em_default' });
    } else if (acKey) {
      skeletons.push({ id: portraitModelId, character: id, kind: 'portrait', label: 'Assist2D 立绘', file: acKey, spineKey: acKey, defaultAnimation: '' });
    }
    if (acKey && stKey) {
      skeletons.push({ id: `m_ac_${stem}`, character: id, kind: 'cg', label: 'Assist2D 骨骼演出', file: acKey, spineKey: acKey, defaultAnimation: '' });
    }
    // HS Spine units belonging to this stem (e.g. unit starts with stem and ends _mc/_ac, or HSMotion scripts)
    const hsUnits = [...hsByUnit.keys()].filter(u => u.replace(/_(mc|ac)$/, '') === stem);
    for (const hsUnit of hsUnits) {
      const anims = collectHsAnims(scripts, hsUnit);
      skeletons.push({
        id: `m_${hsUnit}`, character: id, kind: 'cg', label: `H 动态骨骼（${anims.length} 段动作）`,
        file: hsByUnit.get(hsUnit)!, spineKey: hsByUnit.get(hsUnit)!, animations: anims, defaultAnimation: anims[0] || '',
      });
    }
    const fullName = nickname && nickname !== name ? `${name}（${nickname}）` : name;
    characters.push({
      id, name: fullName, nickname, iconUni: unit, cv: '', rarities: [] as string[],
      portraits: [{ phase: 'default', label: '立绘', model: portraitModelId }],
      cg: [] as any[], voices: [] as any[], collected: false,
    });
  });

  const charById = new Map(characters.map(c => [c.id, c]));
  const storiesMeta: any[] = [];
  const movieSet = new Set<string>();
  const stillSet = new Set<string>();
  const storyFiles: Array<[string, unknown]> = [];
  const storyVoicesByChar = new Map<string, Map<string, any>>();
  const stillsByChar = new Map<string, Set<string>>();
  const moviesByChar = new Map<string, Set<string>>();
  const addRefsToChar = (cid: string | undefined, refs: { stills: string[]; movies: string[] }) => {
    if (!cid || !charById.has(cid)) return;
    let s = stillsByChar.get(cid); if (!s) { s = new Set(); stillsByChar.set(cid, s); }
    let m = moviesByChar.get(cid); if (!m) { m = new Set(); moviesByChar.set(cid, m); }
    for (const st of refs.stills) s.add(st);
    for (const mv of refs.movies) m.add(mv);
  };

  let compiledCount = 0;
  for (const key of Object.keys(scripts).sort()) {
    if (key.includes('subscript') || key.startsWith('Novel/Script/Common/')) continue;
    const base = key.split('/').pop() || key;
    if (/^(Sample|test_)/i.test(base)) continue;
    const raw = scripts[key];
    const cat = categoryOf(key, raw);
    const compiled = compileStory(raw, { macros, tweens, sounds: soundsType });
    if (compiled.dialogue < 2) continue;

    const parts = key.split('/');
    let primaryCharId = '';
    let title = '';
    const titleTag = /\[Title\s+([^\]]+)\]/.exec(raw);
    if (titleTag) {
      const ta = parseAttrs(titleTag[1]);
      title = [ta.ChapterText, ta.TitleText].filter(Boolean).join(' ').trim();
    }
    if (cat.category === 'episode' || cat.category === 'secret') {
      const folderUnit = parts[3] || '';
      const stem = folderUnit.replace(/_(mc|ac)$/, '');
      primaryCharId = idByStem.get(stem) || '';
      const cname = charById.get(primaryCharId)?.name || stem;
      const suffix = base.slice(folderUnit.length).replace(/^_/, '');
      title = `${cname} ${suffix || base}`;
    } else if (cat.category === 'legekuro') {
      // Folder like hs_amaterasu / hs_amaterasu_link -> base romanized name token
      const folder = (parts[3] || base).replace(/^hs_/, '');
      const baseToken = folder.split('_')[0];
      const matchStems = [...idByStem.keys()].filter(s => s.split('_')[0] === baseToken);
      if (matchStems.length) primaryCharId = idByStem.get(matchStems[0]) || '';
    } else if (cat.category === 'profile') {
      const prStem = base.replace(/^pr_/, '').replace(/_(mc|ac)$/, '');
      primaryCharId = idByStem.get(prStem) || idByStem.get(base.replace(/^pr_/, '')) || '';
      if (!primaryCharId) {
        const matched = [...idByStem.keys()].find(s => base === `pr_${s}` || base === `pr_${s}_mc` || base === `pr_${s}_ac`);
        if (matched) primaryCharId = idByStem.get(matched)!;
      }
      const cname = charById.get(primaryCharId)?.name || prStem;
      title = `${cname} 角色语音集`;
      // Extract Talk entries for the voice tab
      const voices: any[] = [];
      for (const tm of raw.matchAll(/\[Talk\s+([^\]]+)\]([\s\S]*?)\[\/Talk\]/g)) {
        const a = parseAttrs(tm[1]);
        const txt = cleanText(tm[2]);
        if (a.Path && txt) {
          voices.push({ tag: a.Path, label: a.Name || txt.slice(0, 12), group: a.Category || 'System', text: txt });
        }
      }
      if (primaryCharId && voices.length) {
        const target = charById.get(primaryCharId);
        if (target && target.voices.length < voices.length) target.voices = voices;
      }
    }
    if (!title) {
      // For non-episode scripts use primary speaker name if recognizable
      const firstName = [...characterPaths.get(key) || []].map(s => charById.get(idByStem.get(s) || '')?.name).find(Boolean);
      title = title || (cat.category === 'legekuro' && firstName ? `${firstName} · ${base}` : base);
    }

    const matchedCharIds = new Set<string>();
    for (const stem of characterPaths.get(key) || []) {
      const cid = idByStem.get(stem);
      if (cid) matchedCharIds.add(cid);
    }
    // Also associate characters who actually deliver voiced lines in this script.
    for (const stem of Object.keys(compiled.unitVoices || {})) {
      const cid = idByStem.get(stem);
      if (!cid) continue;
      matchedCharIds.add(cid);
      let mv = storyVoicesByChar.get(cid);
      if (!mv) { mv = new Map(); storyVoicesByChar.set(cid, mv); }
      for (const item of compiled.unitVoices[stem]) {
        if (!mv.has(item.tag)) mv.set(item.tag, { tag: item.tag, label: (item.label || item.tag).slice(0, 22), group: '剧情台词' });
      }
    }
    // Match speaking character names (speaker names in scripts without Character Path= declarations).
    for (const st of compiled.steps) {
      if (st[0] !== 0 || typeof st[1] !== 'string' || !st[1]) continue;
      const spName = st[1].split('（')[0].trim();
      for (const cid of charNameToIds.get(spName) || []) matchedCharIds.add(cid);
    }
    if (primaryCharId) matchedCharIds.add(primaryCharId);
    if (!primaryCharId && matchedCharIds.size === 1 && cat.category === 'event') {
      primaryCharId = [...matchedCharIds][0];
    }
    const charactersList = [...matchedCharIds].filter(cid => cid !== primaryCharId).slice(0, 32);

    const id = storyIdFor(key);
    const tags = cat.isH ? ['H'] : [];
    const meta = {
      id, title, category: cat.category, categoryLabel: cat.categoryLabel,
      file: `stories/${id}.json`, dialogue: compiled.dialogue, voiceTotal: compiled.voiceTotal,
      characters: charactersList, character: primaryCharId || 'main', tags, complete: true,
      sourceKey: key,
    };
    storiesMeta.push(meta);
    for (const m of compiled.refs.movies) movieSet.add(m);
    for (const st of compiled.refs.stills) stillSet.add(st);
    storyFiles.push([`library/stories/${id}.json`, { id, title, category: cat.category, steps: compiled.steps, refs: compiled.refs }]);
    for (const cid of matchedCharIds) addRefsToChar(cid, compiled.refs);
    compiledCount++;
    if (onProgress && compiledCount % 250 === 0) onProgress(`已编译 ${compiledCount} 篇剧本…`);
  }

  // Voice fallback for characters without a matching Profile script: use h/c speech tags from sounds matching stem
  const soundsByUnit = new Map<string, any[]>();
  for (const [tag, r] of Object.entries(soundRows)) {
    if (r.type !== 'vc') continue;
    const seg = r.path.split('/');
    // voice/character/mc/<unit>/sheet or voice/character/ac/<unit>/sheet
    const ui = seg.indexOf('voice') >= 0 ? seg.indexOf('character') : -1;
    const unit = ui >= 0 ? seg[ui + 2] : '';
    if (!unit) continue;
    const stem = unit.replace(/_(mc|ac)$/, '');
    let list = soundsByUnit.get(stem);
    if (!list) { list = []; soundsByUnit.set(stem, list); }
    if (list.length < 160) list.push({ tag, label: tag.replace(`${unit}_`, ''), group: r.comment || tag.split('_')[0], text: '' });
  }
  for (const c of characters) {
    const stem = c.iconUni.replace(/_(mc|ac)$/, '');
    const merged = new Map<string, any>();
    for (const v of c.voices || []) if (!merged.has(v.tag)) merged.set(v.tag, v);
    const sv = storyVoicesByChar.get(c.id);
    if (sv) for (const [tag, v] of sv) if (!merged.has(tag)) merged.set(tag, v);
    if (soundsByUnit.has(stem)) for (const v of soundsByUnit.get(stem)!) if (!merged.has(v.tag)) merged.set(v.tag, v);
    c.voices = [...merged.values()].slice(0, 1500);
    // Build CG list (stills + video movies) from related stories
    const stills = [...(stillsByChar.get(c.id) || [])].slice(0, 150);
    const movies = [...(moviesByChar.get(c.id) || [])].slice(0, 80);
    c.cg = [
      ...stills.map(k => ({ key: k, kind: 'image', label: shortStillLabel(k) })),
      ...movies.map(k => ({ key: k, kind: 'video', label: `動画 ${k.split('/').pop()}` })),
    ];
  }

  const allStills = Object.keys(runtimeKeys).filter(k => k.startsWith('Novel/Still/') && !k.includes('/Legekuro/')).sort();
  // Sets above already collect all referenced stills/movies across scripts.
  const mainStillPool = [...new Set([...stillSet, ...allStills])].slice(0, 600);
  const mainMoviePool = [...movieSet].slice(0, 300);

  const mainCharacter = {
    id: 'main', name: '全部剧情与回想', nickname: '', cv: '', isMain: true,
    portraits: [] as any[], collected: false,
    cg: [
      ...mainStillPool.map(k => ({ key: k, kind: 'image', label: shortStillLabel(k) })),
      ...mainMoviePool.map(k => ({ key: k, kind: 'video', label: `動画 ${k.split('/').pop()}` })),
    ],
    voices: [] as any[],
  };

  const indexData = {
    version: 1,
    updatedAt: new Date().toISOString(),
    characters: [mainCharacter, ...characters],
    stories: storiesMeta,
    skeletons,
    images: [], audio: [],
    stats: {
      characters: characters.length,
      stories: storiesMeta.length,
      dialogue: storiesMeta.reduce((a, s) => a + s.dialogue, 0),
      voiceLines: storiesMeta.reduce((a, s) => a + s.voiceTotal, 0),
      skeletons: skeletons.length,
    },
  };

  const files: Record<string, unknown> = {
    'metadata/catalog.json': { version: 1, updatedAt: indexData.updatedAt, stats: indexData.stats },
    'metadata/keys.json': runtimeKeys,
    'metadata/sounds.json': soundsCompact,
    ...(input.movies && Object.keys(input.movies).length ? { 'metadata/movies.json': input.movies } : {}),
    'library/index.json': indexData,
  };
  for (const [k, v] of storyFiles) files[k] = v;
  return { files, stats: indexData.stats, meta: storiesMeta };
}
function collectHsAnims(scripts: Record<string, string>, unit: string): string[] {
  const ids = new Set<string>();
  for (const txt of Object.values(scripts)) {
    if (!txt.includes(unit)) continue;
    for (const m of txt.matchAll(/\[HSMotion\s+([^\]]+)\]([\s\S]*?)\[\/HSMotion\]/g)) {
      const a = parseAttrs(m[1]);
      if (a.Unit !== unit) continue;
      for (const cm of m[2].matchAll(/\[HSContent\s+([^\]]+)\]/g)) {
        const ca = parseAttrs(cm[1]);
        if (ca.Id) ids.add(ca.Id);
      }
    }
  }
  return [...ids].sort();
}

function shortStillLabel(key: string): string {
  const parts = key.split('/');
  return parts.slice(2).join('/') || key;
}
