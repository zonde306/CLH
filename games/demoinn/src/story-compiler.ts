import { pickModelAnimation, type ModelAssets } from './spine-meta.ts';

export interface AvgRow {
  ID: number;
  AvgGroupID: number;
  CharName?: string;
  Dialogue?: string;
  VOKey?: string;
  VideoKey?: string;
  IsVideoLoop?: boolean;
  BgmKey?: string;
  SFX?: Array<[string, number]>;
  Background?: string;
  ModelOrderList?: number[];
  Transitions?: unknown[][];
  [key: string]: unknown;
}

export interface ModelView {
  slot: number;
  kind: string;
  modelId?: string;
  image?: string;
  charId?: string;
  x: number;
  y: number;
  scale: number;
  anim: string;
}

export interface SfxEvent { file: string; delay: number }

export interface StoryStep {
  index: number;
  speaker: string;
  text: string;
  bg?: string | null;
  bgm?: string | null;
  video?: string | null;
  videoLoop?: boolean;
  sfx?: SfxEvent[];
  models: ModelView[];
}

export interface CompilerContext {
  lang: Record<string, string>;
  models: Record<string, ModelAssets>;
  modelCharIds: Record<string, string>;
  modelKinds: Record<string, string>;
  keyToModelId: Record<string, string>;
  stillFallback: Record<string, string>;
  bgFiles: Record<string, string>;
  cutinFiles: Record<string, string>;
  bgmKeyToClip: Record<string, string>;
  bgmFiles: Record<string, string>;
  sfxKeyToClip: Record<string, string>;
  sfxClipFiles: Record<string, string>;
  videoFiles: Record<string, string>;
  defaultBg?: string;
}

interface SlotState {
  kind: 'model' | 'still';
  key: string;
  modelId?: string;
  image?: string;
  charId: string;
  x: number;
  y: number;
  scale: number;
  animWanted: string;
}

function cleanText(raw: string): string {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\\n/g, '\n')
    .trim();
}

export function resolveSpeaker(rawName: unknown, lang: Record<string, string>): string {
  const key = String(rawName ?? '').trim();
  if (!key) return '';
  let name = lang[key.toLowerCase()] || key;
  if (key.toUpperCase() === 'AVG_USERNAME' || name === '{0}') name = 'あなた';
  name = cleanText(name).replace(/\{0\}/g, 'あなた');
  if (name === 'ナレーション' || name === 'narration') return '';
  return name;
}

export function classifyGroup(gid: number, lang: Record<string, string>, rows: AvgRow[]): {
  category: string; categoryLabel: string; adult: boolean; characterId?: string; title: string;
} {
  let category = 'event';
  let categoryLabel = '活动与特别剧情';
  let adult = false;
  let characterId: string | undefined;
  let fallbackLabel = '特别剧情';

  if (gid < 100000) {
    category = 'main'; categoryLabel = '主线剧情'; fallbackLabel = '主线';
  } else if ((gid >= 300000 && gid < 400000) || gid === 3002101) {
    category = 'bond'; categoryLabel = '角色羁绊'; characterId = String(Math.floor(gid / 100)); fallbackLabel = '角色剧情';
  } else if (gid >= 400000 && gid < 500000) {
    category = 'h'; categoryLabel = '成人剧情'; adult = true; characterId = String(Math.floor(gid / 100)); fallbackLabel = '成人剧情';
  }

  const titleKey = `train_avg_group_name_${gid}`;
  const altTitleKey = `avg_title_${gid}`;
  const langTitle = (lang[titleKey] || lang[altTitleKey] || '').trim();
  let title = langTitle;
  if (!title || title.toLowerCase() === 'null') {
    const firstText = rows.map(r => cleanText(lang[String(r.Dialogue || '').toLowerCase()] || '')).find(t => t.length > 1) || '';
    const snippet = firstText.slice(0, 18);
    title = `${fallbackLabel} #${gid}${snippet ? ` · ${snippet}` : ''}`;
  }
  return { category, categoryLabel, adult, characterId, title };
}

export function compileStoryGroup(gid: number, rows: AvgRow[], ctx: CompilerContext) {
  const info = classifyGroup(gid, ctx.lang, rows);
  const bgLower = new Map(Object.entries(ctx.bgFiles).map(([k, v]) => [k.toLowerCase(), v]));
  const slots = new Map<number, SlotState>();
  const steps: StoryStep[] = [];
  const usedModels = new Set<string>();
  const charIdSet = new Set<string>();
  if (info.characterId) charIdSet.add(info.characterId);

  let curBg = ctx.defaultBg || '';
  let lastEmittedBg = '';
  let curBgm = '';
  let curVideo = '';
  let stepIndex = 0;

  const sorted = [...rows].sort((a, b) => Number(a.ID) - Number(b.ID));
  for (const r of sorted) {
    const bgRaw = String(r.Background ?? '').trim();
    if (bgRaw) {
      const f = ctx.bgFiles[bgRaw] || bgLower.get(bgRaw.toLowerCase());
      if (f) curBg = f;
    }

    for (const t of (r.Transitions || [])) {
      if (!Array.isArray(t) || t.length < 18) continue;
      const key = String(t[17] ?? '').trim();
      if (!key || key === '0' || key === '1.0' || key.toLowerCase() === 'none') continue;
      const slot = Number(t[0]) || 0;
      const t3 = Array.isArray(t[3]) ? t[3] : [0, 0];
      const x = Number(t3[0]) || 0;
      const y = Number(t3[1]) || 0;
      const scale = Number(t[5]) || 1;
      const rawW = String(t[11] ?? '').trim();
      const w = rawW && rawW !== 'None' && rawW !== '0' ? rawW : '';

      if (Math.abs(x) >= 1400) {
        slots.delete(slot);
        continue;
      }

      const modelId = ctx.keyToModelId[key];
      if (modelId && ctx.models[modelId]) {
        const prev = slots.get(slot);
        const nextW = w || (prev?.modelId === modelId ? prev.animWanted : '');
        const cid = ctx.modelCharIds[modelId] || '';
        if (cid && cid.length === 4) charIdSet.add(cid);
        slots.set(slot, {
          kind: 'model', key, modelId, charId: cid, x, y, scale,
          animWanted: nextW,
        });
      } else {
        const fb = ctx.stillFallback[key];
        let img: string | undefined;
        if (fb) {
          if (fb.startsWith('cutin:')) img = ctx.cutinFiles[fb.slice(6)];
          else img = ctx.bgFiles[fb] || bgLower.get(fb.toLowerCase());
        }
        if (img) {
          slots.set(slot, { kind: 'still', key, image: img, charId: key.slice(0, 4), x, y, scale, animWanted: '' });
        } else if (slots.has(slot)) {
          const p = slots.get(slot)!;
          slots.set(slot, { ...p, x, y, scale });
        }
      }
    }

    // z-order from ModelOrderList, then remaining active slots
    const mol = Array.isArray(r.ModelOrderList) ? r.ModelOrderList.map(Number) : [];
    const order: number[] = [];
    for (const s of mol) if (slots.has(s) && !order.includes(s)) order.push(s);
    for (const s of [...slots.keys()].sort((a, b) => a - b)) if (!order.includes(s)) order.push(s);

    const modelViews: ModelView[] = order.map((slotNum) => {
      const st = slots.get(slotNum)!;
      if (st.kind === 'model' && st.modelId) {
        usedModels.add(st.modelId);
        const m = ctx.models[st.modelId];
        const mKind = ctx.modelKinds[st.modelId] === 'portrait' ? 'portrait' : 'cg';
        const anim = pickModelAnimation(m.animations, st.animWanted, m.defaultAnimation, mKind, st.key);
        return { slot: slotNum, kind: mKind, modelId: st.modelId, charId: st.charId, x: st.x, y: st.y, scale: st.scale, anim };
      }
      return { slot: slotNum, kind: 'still', image: st.image || '', charId: st.charId, x: st.x, y: st.y, scale: 1, anim: '' };
    });
    const hasStill = modelViews.some((v) => v.kind === 'still');
    const finalModels = hasStill ? modelViews.filter((v) => v.kind === 'still') : modelViews;

    const step: StoryStep = {
      index: stepIndex++,
      speaker: resolveSpeaker(r.CharName, ctx.lang).replace(/\{0\}/g, 'あなた'),
      text: cleanText(ctx.lang[String(r.Dialogue || '').toLowerCase()] || '').replace(/\{0\}/g, 'あなた'),
      models: finalModels,
    };

    const prevEmittedBg = lastEmittedBg;
    if (curBg && prevEmittedBg !== curBg) { step.bg = curBg; lastEmittedBg = curBg; }

    const bk = String(r.BgmKey ?? '').trim();
    const clip = bk ? ctx.bgmKeyToClip[bk] : '';
    const bgmFile = clip ? (ctx.bgmFiles[clip] || '') : '';
    if (bgmFile && bgmFile !== curBgm) {
      curBgm = bgmFile;
      step.bgm = curBgm;
    }

    const vk = String(r.VideoKey ?? '').trim();
    if (vk && ctx.videoFiles[vk]) {
      if (ctx.videoFiles[vk] !== curVideo) {
        curVideo = ctx.videoFiles[vk];
        step.video = curVideo;
      } else {
        step.video = curVideo; // keep video visible on subsequent rows
      }
      step.videoLoop = Boolean(r.IsVideoLoop);
    } else if (vk === '0' && curVideo) {
      curVideo = '';
      step.video = null;
    }

    const sfxEvents: SfxEvent[] = [];
    for (const s of (r.SFX || [])) {
      if (!Array.isArray(s) || !s[0]) continue;
      const name = String(s[0]);
      const c = ctx.sfxKeyToClip[name] || ctx.sfxKeyToClip[name.toLowerCase()] || name.toLowerCase();
      const file = ctx.sfxClipFiles[c] || '';
      if (file) sfxEvents.push({ file, delay: Number(s[1]) || 0 });
    }
    if (sfxEvents.length) step.sfx = sfxEvents;

    steps.push(step);
  }

  // drop consecutive identical no-op steps (nothing visible/text/audio changed) only when text & speaker & models are identical
  const filtered: StoryStep[] = [];
  for (const st of steps) {
    const prev = filtered[filtered.length - 1];
    if (
      prev
      && st.text === prev.text && st.speaker === prev.speaker
      && !st.bg && !st.bgm && !st.sfx && st.video === undefined
      && JSON.stringify(st.models) === JSON.stringify(prev.models)
    ) continue;
    st.index = filtered.length;
    filtered.push(st);
  }

  const storyModels: Record<string, ModelAssets> = {};
  for (const mid of usedModels) storyModels[mid] = ctx.models[mid];

  return {
    id: String(gid),
    title: info.title,
    category: info.category,
    categoryLabel: info.categoryLabel,
    adult: info.adult,
    characterId: info.characterId && Number(info.characterId) > 0 ? info.characterId : undefined,
    charIds: [...charIdSet].filter(c => c.length === 4),
    models: storyModels,
    steps: filtered,
  };
}
