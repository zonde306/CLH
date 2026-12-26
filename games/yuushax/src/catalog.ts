import { createHash } from 'node:crypto';
import {
  BGM_TRACKS, PINZHI_TO_RARITY, QUALITY_TO_RARITY, RARITIES, RESOURCE_BASE,
} from './constants.ts';
import { safeLocalName, type AnyMap } from './source.ts';

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const cleanBgUrl = (url: string) => url.replace(/[?&]\d+$/g, '');

export function cleanRichText(input: unknown): string {
  return String(input ?? '')
    .replace(/\|C:[^&|]+&T:([^|]*)\|/g, '$1')
    .replace(/\|C:[^|]*\|/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\{[a-zA-Z0-9_]+\}/g, '')
    .trim();
}

function joinParts(parts: unknown): string {
  if (!Array.isArray(parts)) return cleanRichText(parts);
  const texts: string[] = [];
  for (const p of parts) {
    if (Array.isArray(p)) texts.push(cleanRichText(p[p.length - 1]));
    else if (typeof p === 'object' && p !== null) texts.push(cleanRichText((p as AnyMap).text));
    else texts.push(cleanRichText(p));
  }
  return texts.filter(Boolean).join('');
}

export function bundleBaseFromUrl(url: string): string {
  const clean = url.split('?')[0].split('#')[0];
  const file = clean.slice(clean.lastIndexOf('/') + 1);
  return file.replace(/\.json$/i, '');
}

interface LocalImageEntry { u: string; f: string }
interface ModelEntry {
  ske: string; atlas: string; png: string; skeJson?: string;
  dir: string; armature: string; animations: string[];
}
export interface AssetMap {
  version: string;
  images: { [key: string]: LocalImageEntry };
  audios: { [key: string]: LocalImageEntry };
  models: { [key: string]: ModelEntry };
}

export interface CompileResult {
  indexJson: AnyMap;
  stories: { [slug: string]: AnyMap };
  assetMap: AssetMap;
}

export function modelRefForSkeleton(group: string, name: string): string {
  return `${group}/${name}`;
}

export function modelRefForThird(bundleBase: string, stageKey: string): string {
  return `third/${bundleBase}/${stageKey}`;
}

export function compileCatalog(input: {
  ver: AnyMap;
  config: AnyMap;
  version: string;
  thirdBundles: { [bundleBase: string]: AnyMap };
  animations: { [modelRef: string]: { armature: string; animations: string[] } };
}): CompileResult {
  const { ver, config, version, thirdBundles, animations } = input;
  const ui = ver.ui_res || {};
  const sounds = ver.sound || {};
  const skels = ver.skeleton || {};

  const images: AssetMap['images'] = {};
  const audios: AssetMap['audios'] = {};
  const models: AssetMap['models'] = {};

  // Build stem index over all ui_res subdirectories (and root-level files).
  const stemMap = new Map<string, { jpg?: string; png?: string }>();
  const addUiFile = (subDir: string, fileName: string) => {
    const rel = subDir ? `ui_res/${subDir}/${fileName}` : `ui_res/${fileName}`;
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0) return;
    const stem = fileName.slice(0, dot);
    const ext = fileName.slice(dot + 1).toLowerCase();
    const entry = stemMap.get(stem) || {};
    if (ext === 'png') entry.png = rel;
    else if (ext === 'jpg' || ext === 'jpeg') entry.jpg = rel;
    else return;
    stemMap.set(stem, entry);
  };
  for (const [key, val] of Object.entries(ui)) {
    if (val && typeof val === 'object') {
      for (const fileName of Object.keys(val as AnyMap)) addUiFile(key, fileName);
    } else {
      addUiFile('', key);
    }
  }

  function resolveUiRel(stemOrRel: unknown, prefer?: 'png' | 'jpg'): string {
    if (!stemOrRel) return '';
    const raw = String(stemOrRel).trim();
    if (raw.startsWith('ui_res/')) return raw;
    const base = raw.slice(raw.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    const entry = stemMap.get(stem);
    if (!entry) return '';
    if (ext === 'png' && entry.png) return entry.png;
    if ((ext === 'jpg' || ext === 'jpeg') && entry.jpg) return entry.jpg;
    if (prefer === 'png') return entry.png || entry.jpg || '';
    if (prefer === 'jpg') return entry.jpg || entry.png || '';
    if (/_sy$|_js$|_ka$|_lh$|^yp_\d+$/.test(stem)) return entry.png || entry.jpg || '';
    return entry.jpg || entry.png || '';
  }

  function imageUrlForRel(rel: string): string {
    const parts = rel.split('/');
    const fileName = parts[parts.length - 1];
    const subDir = parts.slice(1, -1).join('/');
    const table: AnyMap | undefined = subDir ? ui[subDir] : ui;
    const hash = table?.[fileName];
    if (!hash) return '';
    const ext = fileName.slice(fileName.lastIndexOf('.') + 1);
    const dirPart = subDir ? `${subDir}/` : '';
    return `${RESOURCE_BASE}/ui_res/${dirPart}${hash}.${ext}`;
  }

  function registerUi(stemOrRel: unknown, prefer?: 'png' | 'jpg'): string {
    const rel = resolveUiRel(stemOrRel, prefer);
    if (!rel) return '';
    const u = imageUrlForRel(rel);
    if (!u) return '';
    images[rel] = { u, f: `media/img/${rel}` };
    return rel;
  }

  function registerExtImage(rawUrl: string): { key: string; relOrKey: string; localFile: string } {
    const clean = cleanBgUrl(rawUrl);
    const key = `ext-${sha1(clean).slice(0, 16)}`;
    const ext = /\.png(?:$|\?)/i.test(rawUrl) ? 'png' : 'jpg';
    const f = `media/img/ext/${key}.${ext}`;
    images[key] = { u: rawUrl, f };
    return { key, relOrKey: key, localFile: f };
  }

  function registerSound(soundKey: string): string {
    if (!soundKey) return '';
    const clean = soundKey.replace(/\.mp3$/i, '');
    const u = `${RESOURCE_BASE}/sound/${sounds[`${clean}.mp3`] || sounds[soundKey] || ''}.mp3`;
    if (!sounds[`${clean}.mp3`] && !sounds[soundKey]) return '';
    audios[clean] = { u, f: `media/audio/${safeLocalName(clean)}.mp3` };
    return clean;
  }

  function registerExtAudio(rawUrl: string): string {
    if (!rawUrl) return '';
    const clean = cleanBgUrl(rawUrl);
    const key = `ext-${sha1(clean).slice(0, 16)}`;
    audios[key] = { u: clean, f: `media/audio/${key}.mp3` };
    return key;
  }

  function findSkeletonGroup(resId: string): string {
    for (const g of ['hero', 'hero25', 'fuli', 'effect']) {
      if (skels[g]?.[resId]) return g;
    }
    return '';
  }

  function skeletonModelUrl(group: string, name: string, fileKey: string): string {
    const hash = skels[group]?.[name]?.[fileKey];
    if (!hash) return '';
    const ext = fileKey.slice(fileKey.lastIndexOf('.') + 1);
    return `${RESOURCE_BASE}/skeleton/${group}/${encodeURIComponent(name)}/${hash}.${ext}`;
  }

  function registerSkeletonModel(resId: string, groupOverride?: string): { modelRef: string; info: AnyMap | undefined } | null {
    if (!resId) return null;
    const group = groupOverride || findSkeletonGroup(resId);
    if (!group || !skels[group]?.[resId]) return null;
    const ske = skeletonModelUrl(group, resId, 'ske.dbbin');
    const atlas = skeletonModelUrl(group, resId, 'tex.json');
    const png = skeletonModelUrl(group, resId, 'tex.png');
    if (!ske || !atlas || !png) return null;
    const modelRef = modelRefForSkeleton(group, resId);
    const peeked = animations[modelRef] || { armature: 'armatureName', animations: [] };
    const dir = `media/model/local/${safeLocalName(`${group}_${resId}`)}`;
    models[modelRef] = { ske, atlas, png, dir, armature: peeked.armature, animations: peeked.animations };
    return { modelRef, info: models[modelRef] };
  }

  function registerThirdStage(bundleBase: string, stageKey: string): { modelRef: string; info: AnyMap | undefined; stage: AnyMap } | null {
    const bundle = thirdBundles[bundleBase];
    const stage = bundle?.[stageKey];
    if (!stage) return null;
    const modelRef = modelRefForThird(bundleBase, stageKey);
    const ske = stage.dbbinPath || stage.skejsonPath;
    const atlas = stage.texjsonPath;
    const png = stage.pngPath;
    if (!ske || !atlas || !png) return null;
    const peeked = animations[modelRef] || { armature: 'armatureName', animations: [] };
    const dir = `media/model/third/${safeLocalName(`${bundleBase}__${stageKey}`)}`;
    models[modelRef] = { ske, atlas, png, skeJson: stage.skejsonPath, dir, armature: peeked.armature, animations: peeked.animations };
    return { modelRef, info: models[modelRef], stage };
  }

  // ---------------- Catalog builders ----------------
  const skeletons: AnyMap[] = [];
  const skeletonIndex = new Map<string, AnyMap>();
  function addPortraitSkeleton(label: string, modelRef: string, defaultAnimHint: string[], bgLocalFile = ''): string {
    const id = `sk-${safeLocalName(modelRef.replace(/\//g, '-'))}`;
    const existing = skeletonIndex.get(id);
    if (existing) {
      if (bgLocalFile && !existing.bg) existing.bg = bgLocalFile;
      return id;
    }
    const modelInfo = models[modelRef];
    const anims = modelInfo?.animations?.length ? modelInfo.animations : defaultAnimHint;
    const preferred = ['stand', 'Stand', 'idle', 'Idle', 'dazuo', 'wait1', 'effect1', 'effect'];
    let defaultAnimation = preferred.find(n => anims.includes(n)) || '';
    if (!defaultAnimation && defaultAnimHint.length) defaultAnimation = defaultAnimHint.find(n => anims.includes(n)) || anims[0] || defaultAnimHint[0];
    const entry: AnyMap = { id, kind: 'portrait', label, modelRef, defaultAnimation, animations: anims };
    if (bgLocalFile) entry.bg = bgLocalFile;
    skeletons.push(entry);
    skeletonIndex.set(id, entry);
    return id;
  }

  function localFileForRel(rel: string): string {
    if (!rel) return '';
    if (images[rel]) return images[rel].f;
    return `media/img/${rel}`;
  }

  function motionLine(text: string, audioKey: string): AnyMap {
    const line: AnyMap = { text };
    if (audioKey) line.voice = audioKey;
    return line;
  }

  /** Build a motion item from an official local-skeleton welfare row group. */
  function buildLocalWelfareMotion(opts: {
    uid: string; label: string; adult: boolean; groupLabel: string; heroName: string;
    resId: string; bgRel: string; effectCnt?: number; lines: AnyMap[];
    forceDefaultAnim?: string;
  }): AnyMap | null {
    const m = registerSkeletonModel(opts.resId);
    if (!m) return null;
    const anims = (m.info?.animations || []) as string[];
    const effectNames = anims.filter(a => /^effect\d+$/i.test(a)).sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
    const animations = effectNames.length ? effectNames : anims;
    let bgLocal = '';
    if (opts.bgRel) {
      const rel = registerUi(opts.bgRel, 'jpg');
      if (rel) bgLocal = localFileForRel(rel);
    }
    let defaultAnimation = opts.forceDefaultAnim || '';
    if (!defaultAnimation) {
      defaultAnimation = (opts.effectCnt ?? 12) <= 1 && anims.includes('effect')
        ? 'effect'
        : (effectNames[0] || anims[0] || 'stand');
    }
    const item: AnyMap = {
      file: opts.uid,
      label: opts.label,
      adult: opts.adult,
      groupLabel: opts.groupLabel,
      heroName: opts.heroName,
      modelRef: m.modelRef,
      defaultAnimation,
      animations: animations.length ? animations : [defaultAnimation],
      effectCnt: opts.effectCnt ?? 12,
      lines: opts.lines,
      voiceCount: opts.lines.filter(l => l.voice).length,
    };
    if (bgLocal) item.bg = bgLocal;
    return item;
  }

  /** Build motion items for all 3 stages of a thirdUrl R18 bundle. */
  function buildThirdBundleMotions(opts: {
    bundleBase: string; uidPrefix: string; baseLabel: string; groupLabel: string; heroName: string;
    stageFilter?: (stageKey: string, idx: number) => boolean;
  }): AnyMap[] {
    const bundle = thirdBundles[opts.bundleBase];
    if (!bundle) return [];
    const stageKeys = Object.keys(bundle).sort((a, b) => {
      const na = Number(a.slice(a.lastIndexOf('_') + 1)), nb = Number(b.slice(b.lastIndexOf('_') + 1));
      return (Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b));
    });
    const out: AnyMap[] = [];
    stageKeys.forEach((stageKey, idx) => {
      if (opts.stageFilter && !opts.stageFilter(stageKey, idx)) return;
      const reg = registerThirdStage(opts.bundleBase, stageKey);
      if (!reg) return;
      const st = reg.stage;
      const anims = (reg.info?.animations || []) as string[];
      const effectNames = anims.filter(a => /^effect\d+$/i.test(a)).sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
      const txt: AnyMap[] = Array.isArray(st.txt) ? st.txt : [];
      const mp3: AnyMap[] = Array.isArray(st.mp3) ? st.mp3 : [];
      const lines: AnyMap[] = txt.map((row, i) => motionLine(cleanRichText(row.content || row.txt || ''), registerExtAudio(mp3[i]?.path || '')));
      // If a bundle has mp3 lines without txt entries, keep the voices playable.
      if (!lines.length && mp3.length) {
        mp3.forEach((m, i) => lines.push(motionLine(`${opts.baseLabel} 语音 ${i + 1}`, registerExtAudio(m.path))));
      }
      const effectCnt = Number(st.effectCnt) || (effectNames.length || 1);
      const defaultAnimation = effectNames[0] || anims[0] || (effectCnt <= 1 ? 'effect' : 'effect1');
      const item: AnyMap = {
        file: `${opts.uidPrefix}-${stageKey}`,
        label: `${opts.baseLabel} · 阶段 ${idx + 1}`,
        adult: idx > 0 || /XZlv|YH_/.test(opts.bundleBase),
        groupLabel: opts.groupLabel,
        heroName: opts.heroName,
        modelRef: reg.modelRef,
        defaultAnimation,
        animations: effectNames.length ? effectNames : (anims.length ? anims : [defaultAnimation]),
        effectCnt,
        lines,
        voiceCount: lines.filter(l => l.voice).length,
      };
      if (st.bgPath) {
        const img = registerExtImage(st.bgPath);
        item.bg = img.localFile;
        item.cgImage = img.localFile;
      }
      out.push(item);
    });
    return out;
  }

  // ---------------- Stories ----------------
  const storiesMeta: AnyMap[] = [];
  const storyFiles: { [slug: string]: AnyMap } = {};
  const storyMetaById = new Map<string, AnyMap>();

  function addStory(opts: {
    id: string; title: string; category: string; categoryLabel: string; bgm?: string;
    adult?: boolean; tags?: string[]; bg?: string; model?: string; rows: AnyMap[];
  }): AnyMap {
    const id = opts.id.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    const dialogList = opts.rows.filter(r => r && (r.text || r.cg || r.model || r.figure));
    if (!dialogList.length) return {};
    const voiceTotal = dialogList.filter(r => r.voice).length;
    const bgm = opts.bgm || 'bgm_zc';
    registerSound(bgm);
    for (const r of dialogList) {
      if (r.bg) { const rel = registerUi(r.bg); if (rel) r.bg = rel; else delete r.bg; }
      if (r.figure) { const rel = registerUi(r.figure, 'png'); if (rel) r.figure = rel; else delete r.figure; }
      if (r.cg) { const rel = registerUi(r.cg); if (rel) r.cg = rel; else delete r.cg; }
      if (r.icon) { const rel = registerUi(r.icon, 'png'); if (rel) r.icon = rel; else delete r.icon; }
      if (r.model) {
        const ref = String(r.model);
        if (!models[ref]) {
          const parts = ref.split('/');
          const reg = registerSkeletonModel(parts[1], parts[0]);
          if (!reg) { delete r.model; continue; }
        }
      }
      if (r.voice && !audios[r.voice]) {
        if (String(r.voice).startsWith('http')) r.voice = registerExtAudio(String(r.voice));
        else {
          const key = registerSound(String(r.voice));
          if (!key) delete r.voice; else r.voice = key;
        }
      }
    }
    storyFiles[id] = {
      id, title: opts.title, category: opts.category, categoryLabel: opts.categoryLabel,
      bgm, adult: Boolean(opts.adult), bg: opts.bg || '', model: opts.model || '',
      bgms: BGM_TRACKS, dialogList,
    };
    const tags = ['内置', '完整', ...(opts.tags || [])];
    if (opts.adult && !tags.includes('含成人内容')) tags.push('含成人内容');
    const meta: AnyMap = {
      id, title: opts.title, category: opts.category, categoryLabel: opts.categoryLabel,
      file: `stories/${id}.json`, dialogue: dialogList.length, voiceTotal,
      adult: Boolean(opts.adult), tags,
    };
    storiesMeta.push(meta);
    storyMetaById.set(id, meta);
    return meta;
  }

  // Build hero stories and assets per hero.
  const heroList: AnyMap[] = Object.values(config.HeroConfig || {});
  heroList.sort((a, b) => Number(a.id) - Number(b.id));
  const heroByName = new Map<string, AnyMap>();
  for (const h of heroList) heroByName.set(String(h.name), h);

  const skinsByHero = new Map<string, AnyMap[]>();
  for (const s of Object.values(config.HeroSkinConfig || {}) as AnyMap[]) {
    const key = String(s.heroId);
    if (!skinsByHero.has(key)) skinsByHero.set(key, []);
    skinsByHero.get(key)?.push(s);
  }

  const uniNonSpecial = config.HeroUniversityWelfareConfig || {};
  const uniSpecial = config.HeroUniversitySpecialWelfareConfig || {};
  const datingNonSpecial = config.HeroDatingWelfareConfig || {};
  const datingSpecial = config.HeroDatingWelfareSpecialConfig || {};

  // Pre-fetch map: chapter -> special bundle base
  const specialBundleByChapter = new Map<string, string>();
  for (const [chapter, rows] of Object.entries(uniSpecial) as [string, AnyMap[]][]) {
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (row?.thirdUrl) specialBundleByChapter.set(String(row.chapter || chapter), bundleBaseFromUrl(row.thirdUrl));
  }

  const characters: AnyMap[] = [];


  function rarityInfo(h: AnyMap): { rarityId: string; rarityLabel: string } {
    const rarityId = PINZHI_TO_RARITY[h.pinzhi] || QUALITY_TO_RARITY[Number(h.quality)] || 'cheng';
    const label = RARITIES.find(r => r.id === rarityId)?.label || rarityId;
    return { rarityId, rarityLabel: label };
  }

  function makeCharacterBase(id: string, name: string, opts: { rarityId?: string; rarityLabel?: string; icon?: string } = {}): AnyMap {
    const ch: AnyMap = {
      id, name, title: name,
      icon: opts.icon || '',
      portraits: [], motions: [], cg: [], voices: [], storyIds: [],
      hasDynamicCg: true,
    };
    if (opts.rarityId) { ch.rarityId = opts.rarityId; ch.rarityLabel = opts.rarityLabel; }
    return ch;
  }

  function addVoiceItem(ch: AnyMap, label: string, audioKey: string, group: string, seen: Set<string>) {
    if (!audioKey || !audios[audioKey]) return;
    const f = audios[audioKey].f;
    const dedupe = `${group}|${f}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    ch.voices.push({ file: f, audioKey, label, group });
  }

  // ---------------- Per-hero build ----------------
  const allDatingMotions: AnyMap[] = [];
  const allDatingCgs: AnyMap[] = [];
  const allUniMotions: AnyMap[] = [];
  const allUniCgs: AnyMap[] = [];

  for (const h of heroList) {
    const id = String(h.id);
    const rar = rarityInfo(h);
    const iconRel = registerUi(h.smallLihui || h.lihui, 'png') || registerUi(h.lihui, 'jpg');
    const ch = makeCharacterBase(id, String(h.name), { ...rar, icon: iconRel ? localFileForRel(iconRel) : '' });
    const rarLabel = ch.rarityLabel;
    ch.description = `${h.name}（稀有度 ${rarLabel}）`;
    const seenVoices = new Set<string>();
    const seenCg = new Set<string>();
    const portraitPhases = new Set<string>();
    const addPortrait = (slot: AnyMap) => {
      if (portraitPhases.has(slot.phase)) return;
      portraitPhases.add(slot.phase);
      ch.portraits.push(slot);
    };
    const addCg = (stemOrRel: string, label: string, prefer?: 'png' | 'jpg') => {
      const rel = registerUi(stemOrRel, prefer);
      if (!rel) return;
      const f = localFileForRel(rel);
      if (seenCg.has(f)) return;
      seenCg.add(f);
      ch.cg.push({ file: f, label });
    };

    // 1) Main animated DragonBones portrait + static portraits
    if (h.resId) {
      const reg = registerSkeletonModel(String(h.resId));
      if (reg) {
        const bgRel = registerUi(h.lihui, 'jpg');
        const skId = addPortraitSkeleton(`${h.name} 动态立绘`, reg.modelRef, ['stand'], bgRel ? localFileForRel(bgRel) : '');
        addPortrait({ phase: 'live2d-main', label: '动态立绘', model: skId });
      }
    }
    addCg(h.lihui, '主视觉立绘', 'jpg');
    if (ch.cg[0]) addPortrait({ phase: 'static-bg', label: '主视觉立绘', file: ch.cg[0].file });
    const syRel = registerUi(h.divineLiHui, 'png');
    if (syRel) addPortrait({ phase: 'static-sy', label: '透明立绘', file: localFileForRel(syRel) });
    addCg(h.battleLiHui, '战斗结算立绘', 'png');
    addCg(h.heroWinLiHui, '召唤卡面', 'png');

    // 2) Skins: models + portraits + CG + story
    const skins = (skinsByHero.get(id) || []).slice().sort((a, b) => Number(a.id) - Number(b.id));
    for (const skin of skins) {
      const sIconRel = registerUi(skin.img_lihui, 'png') || registerUi(skin.lihui, 'jpg');
      if (sIconRel && !seenCg.has(localFileForRel(sIconRel))) addCg(skin.img_lihui, `皮肤图鉴 · ${skin.name}`, 'png');
      addCg(skin.lihui, `皮肤立绘 · ${skin.name}`, 'jpg');
      addCg(skin.battleLiHui, `皮肤结算 · ${skin.name}`, 'png');
      const sRel = registerUi(skin.lihui, 'jpg');
      if (sRel) addPortrait({ phase: `skin-${skin.id}`, label: `皮肤 · ${skin.name}`, file: localFileForRel(sRel) });
      if (skin.resId) {
        const reg = registerSkeletonModel(String(skin.resId));
        if (reg) {
          const bgLocal = (registerUi(skin.bgRes || skin.lihui, 'jpg'));
          const skId = addPortraitSkeleton(`${skin.name} 动态立绘`, reg.modelRef, ['stand'], bgLocal ? localFileForRel(bgLocal) : '');
          addPortrait({ phase: `skin-db-${skin.id}`, label: `动态 · ${skin.name}`, model: skId });
          const mItem = buildLocalWelfareMotion({
            uid: `skin-model-${skin.id}`, label: `皮肤动态 · ${skin.name}`, adult: false,
            groupLabel: '皮肤立绘动态', heroName: h.name, resId: String(skin.resId),
            bgRel: String(skin.bgRes || skin.lihui || ''),
            effectCnt: 1, forceDefaultAnim: undefined,
            lines: skin.dlg ? [motionLine(String(skin.dlg), '')] : [],
          });
          if (mItem) {
            mItem.defaultAnimation = reg.info?.animations?.includes('stand') ? 'stand' : (mItem.animations[0] || 'stand');
            ch.motions.push(mItem);
          }
        }
      }
      if (skin.note || skin.desc || skin.dlg) {
        const rows: AnyMap[] = [];
        const skinReg = skin.resId ? registerSkeletonModel(String(skin.resId)) : null;
        const skinModelRef = skinReg?.modelRef || '';
        if (skin.desc) rows.push({ name: skin.name, text: String(skin.desc), bg: sRel || undefined, figure: syRel || undefined });
        const paras = String(skin.note || '').split(/\n\s*\n/).map(cleanRichText).filter(Boolean);
        if (skinModelRef) {
          for (const r of rows) if (!r.model) r.model = skinModelRef;
        }
        paras.forEach((p, idx) => rows.push({
          name: idx === 0 ? `${skin.name} · 故事` : '',
          text: p,
          bg: registerUi(skin.bgRes || skin.lihui, 'jpg') || undefined,
          figure: registerUi(skin.divineLiHui, 'png') || undefined,
        }));
        if (skin.dlg) rows.push({ name: h.name, text: String(skin.dlg), figure: registerUi(skin.divineLiHui, 'png') || undefined });
        const st = addStory({
          id: `skin-${skin.id}`, title: `${h.name} · 皮肤剧情「${skin.name}」`,
          category: 'skin-story', categoryLabel: '皮肤剧情', adult: false, bgm: 'bgm_zc',
          rows,
        });
        if (st.id) ch.storyIds.push(st.id);
      }
    }

    // 3) Dating levels (0..3 static CG, level 4 R18 motion or static CG, level 5 R18 third stages or voice lines)
    const datingRows = Array.isArray(datingNonSpecial[id]) ? datingNonSpecial[id] : [];
    const specialRows = Array.isArray(datingSpecial[id]) ? datingSpecial[id] : [];
    const allLevels = new Set<number>();
    for (const lvl of [...datingRows, ...specialRows]) for (const r of (Array.isArray(lvl) ? lvl : [lvl])) {
      if (r && r.level !== undefined) allLevels.add(Number(r.level));
    }
    const sortedLevels = [...allLevels].sort((a, b) => a - b);
    for (const level of sortedLevels) {
      const nonRows: AnyMap[] = Array.isArray(datingRows[level]) ? datingRows[level] : [];
      const spRows: AnyMap[] = Array.isArray(specialRows[level]) ? specialRows[level] : [];
      if (level <= 3) {
        const base = nonRows[0] || spRows[0];
        if (base?.lihui) addCg(base.lihui, `约会 CG ${level + 1}`, 'jpg');
      } else if (level === 4) {
        const specialRow = spRows.find(r => r.thirdUrl || r.sdkResCode);
        const row = nonRows[0] || specialRow;
        const spOrNon = specialRow || row;
        if (spOrNon?.resId) {
          const lines = [...nonRows, ...spRows].filter(r => r.dlg).map(r => motionLine(String(r.dlg), registerSound(String(r.sound || ''))));
          const mItem = buildLocalWelfareMotion({
            uid: `dating-l4-${id}`, label: '约会 · 第4阶段动态', adult: true, groupLabel: '约会动态 CG',
            heroName: h.name, resId: String(spOrNon.resId), bgRel: String(spOrNon.bg || ''),
            effectCnt: 12, lines: lines.length ? lines : [motionLine(`${h.name} · 约会第4阶段`, '')],
          });
          if (mItem) ch.motions.push(mItem);
        } else if (spOrNon?.lihui) {
          addCg(spOrNon.lihui, '约会 CG 4（特殊演出静态图）', 'jpg');
        }
      } else if (level >= 5) {
        const specialThird = spRows.find(r => r.thirdUrl)?.thirdUrl;
        if (specialThird) {
          const bb = bundleBaseFromUrl(String(specialThird));
          const tMotions = buildThirdBundleMotions({
            bundleBase: bb, uidPrefix: `dating-third-${id}`, baseLabel: '约会 R18', groupLabel: '约会 R18 场景',
            heroName: h.name,
          });
          for (const tm of tMotions) {
            ch.motions.push(tm);
            if (tm.cgImage) ch.cg.push({ file: tm.cgImage, label: `${tm.label} 场景图` });
            tm.lines.forEach((ln: AnyMap, i: number) => addVoiceItem(ch, ln.text ? ln.text.slice(0, 32) : `${tm.label} 语音 ${i + 1}`, ln.voice, `${tm.label} 语音`, seenVoices));
          }
          // Non-special level 5 voices also exposed in voice tab
          for (const nr of nonRows) {
            const ak = registerSound(String(nr.sound || ''));
            addVoiceItem(ch, String(nr.dlg || '约会语音').slice(0, 40), ak, '约会语音（通常）', seenVoices);
          }
        } else {
          // Non-special level 5 voice lines with shared local model
          const lines = nonRows.filter(r => r.dlg || r.sound).map(r => motionLine(String(r.dlg || ''), registerSound(String(r.sound || ''))));
          const first = nonRows[0];
          if (first?.resId) {
            const mItem = buildLocalWelfareMotion({
              uid: `dating-l5-${id}`, label: '约会 · 第5阶段动态', adult: true, groupLabel: '约会动态 CG',
              heroName: h.name, resId: String(first.resId), bgRel: String(first.bg || ''),
              effectCnt: 12, lines,
            });
            if (mItem) ch.motions.push(mItem);
          }
          nonRows.forEach((nr, i) => {
            addVoiceItem(ch, String(nr.dlg || `约会语音 ${i + 1}`).slice(0, 40), registerSound(String(nr.sound || '')), '约会语音', seenVoices);
          });
          if (first?.lihui) addCg(first.lihui, '约会 CG 5', 'jpg');
        }
      }
    }

    // 4) University chapters mapped by dlgName === hero.name
    const heroUniChapters: string[] = [];
    for (const [chapter, rowsRaw] of Object.entries(uniNonSpecial) as [string, AnyMap[]][]) {
      const rows = Array.isArray(rowsRaw) ? rowsRaw : [];
      if (rows[0]?.dlgName === h.name) heroUniChapters.push(chapter);
    }
    for (const chapter of heroUniChapters) {
      const rows: AnyMap[] = uniNonSpecial[chapter] || [];
      const first = rows[0];
      const lines = rows.map(r => motionLine(String(r.dlg || ''), registerSound(String(r.sound || ''))));
      if (first?.resId) {
        const mItem = buildLocalWelfareMotion({
          uid: `uni-local-${chapter}`, label: `学园福利 · 第${chapter}章（通常动态）`, adult: false,
          groupLabel: '学园动态（通常）', heroName: h.name, resId: String(first.resId),
          bgRel: String(first.lihui || ''), effectCnt: Number(first.effectCnt) || 12, lines,
        });
        if (mItem) ch.motions.push(mItem);
      }
      const spBase = specialBundleByChapter.get(chapter);
      if (spBase) {
        const tMotions = buildThirdBundleMotions({
          bundleBase: spBase, uidPrefix: `uni-third-${chapter}`, baseLabel: `学园 R18 第${chapter}章`,
          groupLabel: '学园 R18 场景', heroName: h.name,
        });
        for (const tm of tMotions) {
          ch.motions.push(tm);
          if (tm.cgImage) ch.cg.push({ file: tm.cgImage, label: `${tm.label} 场景图` });
          tm.lines.forEach((ln: AnyMap, i: number) => addVoiceItem(ch, ln.text ? ln.text.slice(0, 32) : `${tm.label} 语音 ${i + 1}`, ln.voice, `${tm.label} 语音`, seenVoices));
        }
      }
      rows.forEach((r, i) => addVoiceItem(ch, String(r.dlg || `学园语音 ${i + 1}`).slice(0, 40), registerSound(String(r.sound || '')), '学园福利语音', seenVoices));
      const lihuiRel = registerUi(first?.lihui, 'jpg');
      if (lihuiRel && !seenCg.has(localFileForRel(lihuiRel))) addCg(first.lihui, `学园福利背景 第${chapter}章`, 'jpg');
    }

    // 5) Biography + voice stories (with model / figure / bg / voice / BGM)
    const bioRows: AnyMap[] = [];
    const noteBgRel = registerUi(h.notebg, 'jpg') || registerUi(h.lihui, 'jpg');
    const sy = registerUi(h.divineLiHui, 'png') || syRel;
    const hModel = h.resId ? models[modelRefForSkeleton(findSkeletonGroup(String(h.resId)), String(h.resId))]?.armature : null;
    const heroModelRef = h.resId && hModel ? modelRefForSkeleton(findSkeletonGroup(String(h.resId)), String(h.resId)) : '';
    if (h.birth) {
      bioRows.push({ name: `${h.name} · 基本资料`, text: String(h.birth).replace(/[ \t]{2,}/g, '  '), bg: noteBgRel || undefined, figure: sy || undefined });
    }
    const paras = String(h.note || '').split(/\n\s*\n/).map(cleanRichText).filter(Boolean);
    paras.forEach((p, idx) => bioRows.push({
      name: idx === 0 ? h.name : '', text: p,
      bg: noteBgRel || undefined, figure: sy || undefined,
    }));
    for (const lineField of [h.dlg, h.dialogue, h.guajiDialogue]) {
      const t = cleanRichText(lineField).replace(/^「|」$/g, '');
      if (t && !bioRows.some(r => r.text.includes(t))) {
        bioRows.push({ name: h.name, text: t, bg: noteBgRel || undefined, model: heroModelRef || undefined });
      }
    }
    const bioStory = addStory({
      id: `hero-${id}-bio`, title: `${h.name} · 角色背景故事`, category: 'hero-story', categoryLabel: '角色故事',
      bgm: 'bgm_zc', adult: false, rows: bioRows,
    });
    if (bioStory.id) ch.storyIds.push(bioStory.id);

    // Hero voice story: dating non-special lines + university lines with voice and animated model
    const voiceRows: AnyMap[] = [];
    const heroDatingVoices = ch.voices.filter(v => v.group.startsWith('约会语音') || v.group.startsWith('学园福利语音'));
    for (const v of heroDatingVoices.slice(0, 24)) {
      voiceRows.push({
        name: h.name, text: String(v.label), voice: v.audioKey,
        model: heroModelRef || undefined, figure: sy || undefined, bg: noteBgRel || undefined,
      });
    }
    if (voiceRows.length) {
      const vs = addStory({
        id: `hero-${id}-voices`, title: `${h.name} · 语音剧场`, category: 'voice-story', categoryLabel: '语音剧场',
        bgm: 'bgm01', adult: false, rows: voiceRows,
      });
      if (vs.id) ch.storyIds.push(vs.id);
    }

    // Add character-specific collected motion/cg lists to global overviews for cross-reference
    for (const m of ch.motions) {
      if (m.groupLabel?.startsWith('学园')) allUniMotions.push({ ...m, ownerHeroId: id });
      if (m.groupLabel?.startsWith('约会')) allDatingMotions.push({ ...m, ownerHeroId: id });
    }
    characters.push(ch);
  }
  void allDatingCgs; void allUniCgs; void allUniMotions;

  // ---------------- Overview characters ----------------
  function dedupeMotions(list: AnyMap[]): AnyMap[] {
    const seen = new Set<string>();
    const out: AnyMap[] = [];
    for (const m of list) {
      if (seen.has(m.file)) continue;
      seen.add(m.file);
      out.push(m);
    }
    return out;
  }

  // main overview: global stories + all 79 fyj cards CG
  const main = makeCharacterBase('main', '全剧情与回忆图鉴总览');
  main.icon = characters[0]?.icon || '';
  main.description = '女神祝福、回忆卡、深淵塔与奇遇剧情总览，以及 79 张回忆卡大图。';
  const storyIdsMain: string[] = [];

  // GoddessBless 6 chapter stories
  const gb = config.GoddessBlessStepConfig || {};
  const gbg = config.GoddessBlessStageConfig || {};
  const goddessRowsForGroup = (groupKey: string): AnyMap[] => {
    const steps: AnyMap[] = (gb[groupKey] || []).slice().sort((a, b) => Number(a.step || 0) - Number(b.step || 0));
    return steps.map((st, idx) => ({
      id: `g-${idx}`,
      name: st.titleText && st.titleText !== '？？？' ? String(st.titleText) : (st.titleText || ''),
      text: joinParts(st.text),
      bg: st.bgRes || undefined,
      model: st.effectRes ? modelRefForSkeleton(findSkeletonGroup(String(st.effectRes)) || 'effect', String(st.effectRes)) : undefined,
      anim: 'stand',
      voice: '',
      choices: st.confirm && st.cancel ? [String(st.confirm), String(st.cancel)] : undefined,
    })).filter(r => r.text);
  };
  const goddessModels: string[] = [];
  for (const ref of ['nszf_lfe_lihui', 'nszf_bsd_lihui', 'nszf_swns_lihui']) {
    const reg = registerSkeletonModel(ref, 'effect');
    if (reg) {
      goddessModels.push(reg.modelRef);
      const bgRel = registerUi('nvshenzhufu_bg1', 'jpg');
      addPortraitSkeleton(`${ref} 动态模型`, reg.modelRef, ['stand'], bgRel ? localFileForRel(bgRel) : '');
    }
  }
  const goddessBg = registerUi('nvshenzhufu_bg1', 'jpg');
  Object.keys(gb).sort((a, b) => Number(a) - Number(b)).forEach(groupKey => {
    const rows = goddessRowsForGroup(groupKey);
    const st = addStory({
      id: `goddess-bless-${groupKey}`, title: `幻梦女神 · 女神祝福剧情 第${groupKey}章`,
      category: 'goddess-story', categoryLabel: '女神祝福剧情', bgm: 'bgm01', adult: false,
      bg: goddessBg || '', model: goddessModels[0] || '', rows,
    });
    if (st.id) storyIdsMain.push(st.id);
  });

  // DnfConfig lookBackText + DnfPlotConfig flattened per layer/level group
  const dnfCfg = config.DnfConfig || {};
  const dnfPlot = config.DnfPlotConfig || {};
  const plotGroups = new Map<string, AnyMap[]>();
  const visitPlot = (node: unknown, trail: string) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object' && Array.isArray((item as AnyMap).text)) visitPlot((item as AnyMap).text, trail);
        else if (item && typeof item === 'object' && (item as AnyMap).diaText) {
          const layer = String((item as AnyMap).layerId || trail.split('-')[0] || '1');
          const level = String((item as AnyMap).levelId || '0');
          const key = `${layer}-${level}`;
          if (!plotGroups.has(key)) plotGroups.set(key, []);
          plotGroups.get(key)?.push(item as AnyMap);
        }
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) visitPlot(v, trail ? `${trail}-${k}` : k);
    }
  };
  visitPlot(dnfPlot, '');
  const sortedPlotKeys = [...plotGroups.keys()].sort((a, b) => {
    const [la, va] = a.split('-').map(Number), [lb, vb] = b.split('-').map(Number);
    return la - lb || va - vb;
  });
  sortedPlotKeys.forEach((key, idx) => {
    const items = plotGroups.get(key) || [];
    const rows: AnyMap[] = items.map(it => ({
      name: String(it.diaTitle || '深淵塔'), text: joinParts(it.diaText),
      figure: it.roleRes || undefined,
    }));
    const st = addStory({
      id: `dnf-plot-${idx + 1}`, title: `深淵塔剧情 · ${key.replace('-', ' 层 ')} 区域`,
      category: 'dnf-story', categoryLabel: '深淵塔剧情', bgm: 'bgm_zc', adult: false, rows,
    });
    if (st.id) storyIdsMain.push(st.id);
  });
  const dnfLookRows = Object.values(dnfCfg)
    .sort((a: AnyMap, b: AnyMap) => Number(a.layerId) - Number(b.layerId))
    .map((d: AnyMap) => ({ name: `第 ${d.layerId} 层`, text: String(d.lookBackText || '') })).filter(r => r.text);
  if (dnfLookRows.length) {
    const st = addStory({ id: 'dnf-lookback', title: '深淵塔 · 回顾剧情总览', category: 'dnf-story', categoryLabel: '深淵塔剧情', bgm: 'bgm_zc', rows: dnfLookRows });
    if (st.id) storyIdsMain.push(st.id);
  }

  // VideoBaseConfig 79 memory cards grouped by type
  const vb = config.VideoBaseConfig || {};
  const vt = config.VideoTypeConfig || {};
  const vbByType = new Map<string, AnyMap[]>();
  for (const card of Object.values(vb) as AnyMap[]) {
    const t = String(card.type || '0');
    if (!vbByType.has(t)) vbByType.set(t, []);
    vbByType.get(t)?.push(card);
  }
  for (const [typeKey, cards] of [...vbByType.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    cards.sort((a, b) => Number(a.id) - Number(b.id));
    const typeName = vt[typeKey]?.name || `类型${typeKey}`;
    const rows: AnyMap[] = cards.map(c => ({
      name: String(c.name || '回忆'), text: String(c.desc || '').trim(), cg: c.resId || c.img,
    }));
    const st = addStory({
      id: `memory-type-${typeKey}`, title: `回忆卡剧情 · ${typeName}（${cards.length} 张）`,
      category: 'memory-story', categoryLabel: '回忆卡剧情', bgm: 'bgm01', adult: false, rows,
    });
    if (st.id) storyIdsMain.push(st.id);
  }

  // TaskConfig 12 tutorial dialogues -> 1 story
  const taskRows: AnyMap[] = [];
  for (const t of (Object.values(config.TaskConfig || {}) as AnyMap[]).sort((a, b) => Number(a.id) - Number(b.id))) {
    if (!Array.isArray(t.text)) continue;
    for (const entry of t.text) {
      if (!Array.isArray(entry)) continue;
      taskRows.push({ name: String(entry[0] || t.name || ''), icon: entry[1] || undefined, text: String(entry[2] || '') });
    }
  }
  if (taskRows.length) {
    const st = addStory({ id: 'guide-task-story', title: '序章与新手引导对话集', category: 'guide-story', categoryLabel: '引导与奇遇', bgm: 'bgm_zc', rows: taskRows });
    if (st.id) storyIdsMain.push(st.id);
  }

  // JungleExpeditionDialogConfig -> chunks of 25 dialogues
  const jungleList = (Object.values(config.JungleExpeditionDialogConfig || {}) as AnyMap[]).sort((a, b) => Number(a.dialogId) - Number(b.dialogId));
  for (let start = 0; start < jungleList.length; start += 25) {
    const slice = jungleList.slice(start, start + 25);
    const rows: AnyMap[] = [];
    for (const d of slice) {
      for (const entry of (Array.isArray(d.text) ? d.text : [])) {
        if (!Array.isArray(entry)) continue;
        rows.push({ name: String(entry[0] || '奇遇'), icon: entry[1] || undefined, text: String(entry[2] || '') });
      }
    }
    const chunkIdx = Math.floor(start / 25) + 1;
    const st = addStory({
      id: `jungle-dialog-${chunkIdx}`, title: `探索奇遇对话 第${chunkIdx}辑（#${slice[0]?.dialogId} 起）`,
      category: 'guide-story', categoryLabel: '引导与奇遇', bgm: 'bgm_zc', rows,
    });
    if (st.id) storyIdsMain.push(st.id);
  }

  // BattleFBTalkConfig -> 1 story
  const battleRows: AnyMap[] = [];
  for (const b of Object.values(config.BattleFBTalkConfig || {}) as AnyMap[]) {
    for (const entry of (Array.isArray(b.atkTalkList) ? b.atkTalkList : [])) {
      if (Array.isArray(entry) && entry[2]) battleRows.push({ name: '出撃', text: String(entry[2]) });
    }
    for (const entry of (Array.isArray(b.defTalkList) ? b.defTalkList : [])) {
      if (Array.isArray(entry) && entry[2]) battleRows.push({ name: '防戦', text: String(entry[2]) });
    }
  }
  if (battleRows.length) {
    const st = addStory({ id: 'battle-talks', title: '战斗喊话与台词集', category: 'guide-story', categoryLabel: '引导与奇遇', bgm: 'bgm_gj', rows: battleRows });
    if (st.id) storyIdsMain.push(st.id);
  }

  // All 79 memory card images into main CG gallery
  for (const card of Object.values(vb) as AnyMap[]) {
    const rel = registerUi(card.resId || card.img, 'png');
    if (rel) main.cg.push({ file: localFileForRel(rel), label: `${vt[String(card.type)]?.name || ''} · ${card.name}` });
  }
  main.storyIds = storyIdsMain;

  // goddess overview character
  const goddessChar = makeCharacterBase('goddess', '幻梦女神 · 祝福合集');
  goddessChar.icon = main.cg[0]?.file || characters[0]?.icon || '';
  goddessChar.description = '幻梦女神系统专属剧情、女神阶段私语与女神 DragonBones 动态立绘。';
  goddessChar.storyIds = storiesMeta.filter(s => s.category === 'goddess-story').map(s => s.id);
  // Stage dlg voice-like text story
  const gbsRows: AnyMap[] = [];
  for (const arr of Object.values(gbg) as AnyMap[][]) {
    if (!Array.isArray(arr)) continue;
    for (const st of arr) {
      if (st.dlg) gbsRows.push({ name: '幻梦女神', text: String(st.dlg), model: goddessModels[0] || undefined, bg: goddessBg || undefined });
    }
  }
  if (gbsRows.length) {
    const st = addStory({ id: 'goddess-stage-dlg', title: '幻梦女神 · 阶段私语合集', category: 'goddess-story', categoryLabel: '女神祝福剧情', bgm: 'bgm01', rows: gbsRows });
    if (st.id) goddessChar.storyIds.push(st.id);
  }
  const gModelMotion: AnyMap[] = [];
  goddessModels.forEach((ref, i) => {
    const mi = models[ref];
    const anims = (mi?.animations || []).filter(a => a !== 'effect1' || mi.animations.length === 1);
    const animList = anims.length ? anims : ['stand'];
    gModelMotion.push({
      file: `goddess-model-${i}`, label: `女神动态立绘 ${i + 1}`, adult: false, groupLabel: '女神动态立绘',
      heroName: '幻梦女神', modelRef: ref, defaultAnimation: animList[0], animations: animList,
      effectCnt: 1, lines: [], bg: goddessBg ? localFileForRel(goddessBg) : undefined,
    });
  });
  goddessChar.motions = gModelMotion;
  for (const ref of goddessModels) {
    const sid = `sk-${safeLocalName(ref.replace(/\//g, '-'))}`;
    goddessChar.portraits.push({ phase: `g-${ref}`, label: `${ref} 动态`, model: sid });
  }
  if (goddessBg) {
    goddessChar.cg.push({ file: localFileForRel(goddessBg), label: '女神祝福背景' });
    goddessChar.portraits.push({ phase: 'g-bg', label: '祝福场景背景', file: localFileForRel(goddessBg) });
  }

  // university overview (all non-special + all 28 special bundles, no omissions)
  const uniChar = makeCharacterBase('university', '学园福利总览（全收录）');
  uniChar.icon = characters.find(c => c.motions.some(m => m.groupLabel?.startsWith('学园')))?.icon || main.icon;
  uniChar.description = '全 28 章学园福利：非 R18 动态立绘（84 句配音）与 28 套 R18 DragonBones 动态场景（三阶段全收录）。';
  uniChar.motions = dedupeMotions([
    ...characters.flatMap(c => c.motions.filter(m => m.groupLabel === '学园动态（通常）')),
    ...Array.from({ length: 28 }, (_, i) => String(i + 1))
      .filter(ch => thirdBundles[specialBundleByChapter.get(ch) || ''])
      .flatMap(ch => buildThirdBundleMotions({
        bundleBase: specialBundleByChapter.get(ch) as string, uidPrefix: `uni-all-${ch}`,
        baseLabel: `学园 R18 第${ch}章`, groupLabel: '学园 R18 场景', heroName: '',
      }).map(m => ({ ...m, uidAlt: m.file }))),
  ]);
  // Ensure third overview items get unique file ids relative to per-hero ones
  for (const m of uniChar.motions) {
    if (!m.file.startsWith('uni-all-') && m.file.startsWith('uni-third-')) m.file = `ov-${m.file}`;
  }
  const uniVoicesSeen = new Set<string>();
  for (const chNum of Object.keys(uniNonSpecial).sort((a, b) => Number(a) - Number(b))) {
    for (const r of (uniNonSpecial[chNum] || []) as AnyMap[]) {
      const ak = registerSound(String(r.sound || ''));
      addVoiceItem(uniChar, `第${chNum}章 ${r.dlgName}：${String(r.dlg || '').slice(0, 24)}`, ak, `学园通常语音 第${chNum}章`, uniVoicesSeen);
    }
  }
  for (const m of uniChar.motions) {
    if (m.bg && m.cgImage && !uniChar.cg.some((c: AnyMap) => c.file === m.bg)) {
      uniChar.cg.push({ file: m.bg, label: `${m.label} 场景图` });
    }
  }
  // Also add non-special lihui backgrounds to CG
  for (const rowsRaw of Object.values(uniNonSpecial) as AnyMap[][]) {
    const rel = registerUi(rowsRaw[0]?.lihui, 'jpg');
    if (rel && !uniChar.cg.some((c: AnyMap) => c.file === localFileForRel(rel))) {
      uniChar.cg.push({ file: localFileForRel(rel), label: `学园立绘背景 ${rowsRaw[0]?.lihui}` });
    }
  }

  // dating overview (all dating motions across heroes, deduped by modelRef+lines signature)
  const datingChar = makeCharacterBase('dating', '约会福利总览（46 人）');
  datingChar.icon = characters.find(c => c.id === '1024')?.icon || main.icon;
  datingChar.description = '全角色约会动态、22 套 R18 三阶段场景与全部约会语音的总览。';
  const datingMotionMap = new Map<string, AnyMap>();
  for (const c of characters) {
    for (const m of c.motions) {
      if (m.groupLabel?.startsWith('约会')) {
        const key = `${m.modelRef}|${m.label}`;
        if (!datingMotionMap.has(key)) datingMotionMap.set(key, m);
      }
    }
  }
  datingChar.motions = [...datingMotionMap.values()];
  const datingVoiceSeen = new Set<string>();
  for (const c of characters) {
    for (const v of c.voices) {
      if (String(v.group).includes('约会')) addVoiceItem(datingChar, `${c.name}：${v.label}`, v.audioKey, '约会语音总览', datingVoiceSeen);
    }
  }
  for (const m of datingChar.motions) {
    if (m.bg && m.cgImage && !datingChar.cg.some((c: AnyMap) => c.file === m.bg)) datingChar.cg.push({ file: m.bg, label: `${m.label} 场景图` });
  }

  // Attach goddess portrait slots to main overview too.
  goddessModels.forEach((ref, i) => {
    const sid = `sk-${safeLocalName(ref.replace(/\//g, '-'))}`;
    main.portraits.push({ phase: `main-goddess-${i}`, label: `女神动态模型 ${i + 1}`, model: sid });
  });

  // Ensure hero overview pointers: also give every character explicit story metadata via profile.
  const finalCharacters = [...characters, main, goddessChar, uniChar, datingChar];
  const stats = {
    characters: finalCharacters.length,
    stories: storiesMeta.length,
    portraits: finalCharacters.reduce((n, c) => n + c.portraits.length, 0),
    cg: finalCharacters.reduce((n, c) => n + c.cg.length, 0),
    motions: finalCharacters.reduce((n, c) => n + c.motions.length, 0),
    voices: finalCharacters.reduce((n, c) => n + c.voices.length, 0),
    models: Object.keys(models).length,
    skeletons: skeletons.length,
  };

  const indexJson: AnyMap = {
    generatedAt: new Date().toISOString(),
    version,
    bgms: BGM_TRACKS,
    characters: finalCharacters,
    skeletons,
    stories: storiesMeta,
    stats,
  };
  return { indexJson, stories: storyFiles, assetMap: { version, images, audios, models } };
}


