import crypto from 'node:crypto';
import { BGM_TRACKS, GAME_ID, PINZHI_TO_RARITY, RARITY_LABELS, RESOURCE_BASE } from './constants.ts';
import { safeLocalName, type AnyMap } from './source.ts';

export function cleanRichText(input: unknown): string {
  if (input == null) return '';
  let s = String(input);
  // Format: |C:0xFFA500&T:ラファエル|
  s = s.replace(/\|C:[^&|]+&T:([^|]*)\|/g, '$1');
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/\\n/g, '\n');
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function shortHash(s: string, len = 20): string {
  return crypto.createHash('md5').update(s).digest('hex').slice(0, len);
}

function extOfImageUrl(url: string): string {
  const m = url.split('?')[0].match(/\.(png|jpe?g|webp)$/i);
  if (!m) return '.jpg';
  const e = m[0].toLowerCase();
  return e === '.jpeg' ? '.jpg' : e;
}

export function bundleBaseFromUrl(url: string): string {
  try {
    const u = new URL(url.split('?')[0]);
    const parts = u.pathname.split('/').filter(Boolean);
    return (parts[parts.length - 2] || shortHash(url)).replace(/[^A-Za-z0-9_-]/g, '_');
  } catch {
    return shortHash(url);
  }
}

export interface AssetMap {
  version: string;
  images: Record<string, { u: string; f: string }>;
  audios: Record<string, { u: string; f: string }>;
  videos: Record<string, { u: string; f: string }>;
  models: Record<string, { ske: string; atlas: string; png: string; skeJson?: string; dir: string; armature: string; animations: string[]; effectCnt?: number }>;
}

export interface CompileResult {
  assetMap: AssetMap;
  indexJson: AnyMap;
  stories: Record<string, AnyMap>;
}

function toSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-') || 'story';
}

function flattenRows(node: unknown): AnyMap[] {
  const out: AnyMap[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) { for (const item of n) walk(item); return; }
    if (n && typeof n === 'object') out.push(n as AnyMap);
  };
  walk(node);
  return out;
}

/** Extract valid video filenames referenced via videoRes or sdkResCode ("mp4_xxx#a,b,c"). */
function videoNamesFromRow(row: AnyMap, verVideo: AnyMap): string[] {
  const out: string[] = [];
  const pushStem = (raw: unknown) => {
    const stem = String(raw || '').trim().replace(/\.mp4$/i, '');
    if (!stem || !/^[A-Za-z0-9_]+$/.test(stem)) return;
    const file = `${stem}.mp4`;
    if (verVideo && verVideo[file] && !out.includes(file)) out.push(file);
  };
  pushStem(row.videoRes);
  const code = String(row.sdkResCode || '');
  if (code.startsWith('mp4')) {
    for (const part of code.split('#').slice(1)) {
      for (const name of part.split(',')) {
        // Avoid fragments like "mp4_xxx" from repeated concatenated codes.
        if (/^mp4_/i.test(name.trim())) continue;
        pushStem(name);
      }
    }
  }
  return out;
}

export function compileCatalog(input: {
  ver: AnyMap;
  config: AnyMap;
  defaultRes: AnyMap;
  version: string;
  thirdBundles: Record<string, AnyMap>;
  animations: Record<string, { armature: string; animations: string[] }>;
}): CompileResult {
  const { ver, config, defaultRes, version, thirdBundles, animations } = input;
  const assetMap: AssetMap = { version, images: {}, audios: {}, videos: {}, models: {} };
  const skeletons: AnyMap[] = [];
  const skelByModelRef = new Map<string, string>();
  const stories: Record<string, AnyMap> = {};
  const storyMeta: AnyMap[] = [];
  const storyHeroes = new Map<string, Set<string>>();

  const dres: Record<string, string> = {};
  for (const r of (defaultRes?.resources || [])) {
    if (r && typeof r === 'object' && typeof r.name === 'string' && typeof r.url === 'string') {
      dres[r.name] = r.url;
    }
  }

  const skVer = ver.skeleton || {};
  const hasSkeleton = (group: string, rawName: string) => {
    const clean = String(rawName || '').replace(/\/+$/, '');
    return Boolean(clean && skVer[group] && skVer[group][clean]);
  };

  const useImage = (keyOrUrlOrPath: unknown): string => {
    const raw = String(keyOrUrlOrPath || '').trim();
    if (!raw) return '';
    if (assetMap.images[raw]) return raw;
    if (/^https?:\/\//i.test(raw)) {
      assetMap.images[raw] = {
        u: raw,
        f: `media/img/third/${shortHash(raw.split('?')[0])}${extOfImageUrl(raw)}`,
      };
      return raw;
    }
    let rel = '';
    if (dres[raw] && /\.(?:png|jpe?g|webp)$/i.test(dres[raw])) rel = dres[raw];
    else if (/^(?:ui_res|mc)\/.+\.(?:png|jpe?g|webp)$/i.test(raw)) rel = raw;
    if (!rel) return '';
    const cleanRel = rel.split('/').map(safeLocalName).join('/');
    assetMap.images[raw] = { u: `${RESOURCE_BASE}/${cleanRel}`, f: `media/img/${cleanRel}` };
    return raw;
  };

  const imgFile = (keyOrUrlOrPath: unknown): string => {
    const k = useImage(keyOrUrlOrPath);
    return k && assetMap.images[k] ? assetMap.images[k].f : '';
  };

  const hasSound = (raw: string): boolean => {
    if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return false;
    const file = raw.endsWith('.mp3') ? raw : `${raw}.mp3`;
    return Boolean(ver.sound && ver.sound[file]);
  };

  const useAudio = (raw: unknown): string => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (assetMap.audios[s]) return s;
    if (/^https?:\/\//i.test(s)) {
      assetMap.audios[s] = { u: s, f: `media/audio/third/${shortHash(s.split('?')[0])}.mp3` };
      return s;
    }
    if (!hasSound(s)) return '';
    const stem = s.endsWith('.mp3') ? s.slice(0, -4) : s;
    assetMap.audios[s] = { u: `${RESOURCE_BASE}/sound/${stem}.mp3`, f: `media/audio/sound/${stem}.mp3` };
    return s;
  };

  const useVideo = (nameOrFile: unknown): string => {
    const s = String(nameOrFile || '').trim().replace(/\.mp4$/i, '');
    if (!s || !/^[A-Za-z0-9_]+$/.test(s)) return '';
    const file = `${s}.mp4`;
    if (!(ver.video && ver.video[file])) return '';
    if (!assetMap.videos[file]) {
      assetMap.videos[file] = { u: `${RESOURCE_BASE}/video/${file}`, f: `media/video/${file}` };
    }
    return file;
  };

  const animInfo = (modelRef: string, fallbackAnims?: string[]) => {
    const hit = animations[modelRef];
    if (hit && (hit.animations.length || !fallbackAnims?.length)) return hit;
    return { armature: 'armatureName', animations: fallbackAnims || [] };
  };

  const useModel = (group: string, rawName: string, opts: { defaultAnim?: string; bg?: string; label?: string } = {}): { modelRef: string; animations: string[] } | null => {
    const clean = String(rawName || '').replace(/\/+$/, '');
    if (!clean) return null;
    if (group !== 'third' && !hasSkeleton(group, clean)) return null;
    const modelRef = `sk:${group}/${clean}`;
    if (!assetMap.models[modelRef]) {
      const base = `${RESOURCE_BASE}/skeleton/${group}/${clean}`;
      const info = skVer[group][clean] || {};
      assetMap.models[modelRef] = {
        ske: `${base}/ske.dbbin`,
        atlas: `${base}/tex.json`,
        png: `${base}/tex.png`,
        skeJson: info['ske.json'] ? `${base}/ske.json` : undefined,
        dir: `media/model/${group}/${safeLocalName(clean)}`,
        armature: 'armatureName',
        animations: [],
      };
    }
    const info = animInfo(modelRef);
    assetMap.models[modelRef].animations = info.animations;
    assetMap.models[modelRef].armature = info.armature;
    void opts.defaultAnim;
    return { modelRef, animations: info.animations };
  };

  const useThirdModel = (bundleBase: string, stageKey: string, stage: AnyMap): { modelRef: string; animations: string[] } | null => {
    if (!stage?.dbbinPath || !stage?.texjsonPath || !stage?.pngPath) return null;
    const modelRef = `sk:third/${safeLocalName(bundleBase)}_${safeLocalName(stageKey)}`;
    if (!assetMap.models[modelRef]) {
      assetMap.models[modelRef] = {
        ske: String(stage.dbbinPath),
        atlas: String(stage.texjsonPath),
        png: String(stage.pngPath),
        skeJson: stage.skejsonPath ? String(stage.skejsonPath) : undefined,
        dir: `media/model/third/${safeLocalName(bundleBase)}/${safeLocalName(stageKey)}`,
        armature: 'armatureName',
        animations: [],
        effectCnt: Number(stage.effectCnt) || 0,
      };
    }
    const info = animInfo(modelRef);
    assetMap.models[modelRef].animations = info.animations;
    assetMap.models[modelRef].armature = info.armature;
    return { modelRef, animations: info.animations };
  };

  const addPortraitModel = (modelRef: string, label: string, defaultAnim: string, bgKey?: string): string => {
    let skelId = skelByModelRef.get(modelRef);
    if (!skelId) {
      skelId = `skel-${shortHash(modelRef, 12)}`;
      skelByModelRef.set(modelRef, skelId);
      const m = assetMap.models[modelRef];
      const anims: string[] = m?.animations || [];
      const chosenDefault = defaultAnim && anims.includes(defaultAnim) ? defaultAnim : (anims.includes('effect') ? 'effect' : (anims[0] || defaultAnim || ''));
      const entry: AnyMap = {
        id: skelId, kind: 'portrait', label, modelRef,
        defaultAnimation: chosenDefault,
        animations: m?.animations || [],
      };
      if (bgKey) entry.bg = bgKey;
      skeletons.push(entry);
    }
    return skelId;
  };

  const addStory = (opts: {
    id: string; heroIds?: string[]; title: string; category: string; categoryLabel: string;
    bg?: string; bgm?: string; adult?: boolean; model?: string; rows: AnyMap[];
  }) => {
    const cleanRows = opts.rows.filter(r => r && (r.text || r.cg || r.bg || r.figure || r.model || r.video));
    if (!cleanRows.length) return null;
    let slug = toSlug(opts.id);
    let n = 2;
    while (stories[slug]) slug = `${toSlug(opts.id)}-${n++}`;
    const heroIds = Array.from(new Set(opts.heroIds || [])).map(String);
    const bgm = opts.bgm || 'bgm01';
    useAudio(bgm);
    const voiceTotal = cleanRows.filter(r => r.voice).length;
    const videoTotal = cleanRows.filter(r => r.video).length;
    storyMeta.push({
      id: slug, title: opts.title, category: opts.category, categoryLabel: opts.categoryLabel,
      file: `stories/${slug}.json`, dialogue: cleanRows.length, voiceTotal, videoTotal,
      adult: Boolean(opts.adult),
      tags: ['内置', '完整', ...(opts.adult ? ['R18'] : []), ...(videoTotal ? ['视频'] : []), ...(voiceTotal ? ['语音'] : [])],
    });
    stories[slug] = {
      id: slug, title: opts.title, category: opts.category, categoryLabel: opts.categoryLabel,
      bg: opts.bg || '', bgm, adult: Boolean(opts.adult), model: opts.model || '',
      heroIds, dialogList: cleanRows,
    };
    for (const hid of heroIds) {
      if (!storyHeroes.has(hid)) storyHeroes.set(hid, new Set());
      storyHeroes.get(hid)!.add(slug);
    }
    return slug;
  };

  const splitLongText = (text: string, maxLen = 260): string[] => {
    const clean = cleanRichText(text);
    if (!clean) return [];
    const paras = clean.split(/\n+/).map(s => s.trim()).filter(Boolean);
    const chunks: string[] = [];
    let cur = '';
    for (const p of paras) {
      if (cur && (`${cur}\n${p}`).length > maxLen) { chunks.push(cur); cur = p; }
      else cur = cur ? `${cur}\n${p}` : p;
    }
    if (cur) chunks.push(cur);
    if (!chunks.length) chunks.push(clean.slice(0, maxLen));
    return chunks;
  };

  const pickChoiceLabels = (rows: AnyMap[]): string[] => {
    const c = rows[0];
    if (!c) return [];
    const a = cleanRichText(c.confirmA);
    const b = cleanRichText(c.confirmB);
    if (a && b) return [a, b];
    return [];
  };

  // -------------------------------------------------------------------------
  // Hero characters
  // -------------------------------------------------------------------------
  const hc = config.HeroConfig || {};
  const heroIds = Object.keys(hc).filter(k => hc[k] && typeof hc[k] === 'object')
    .sort((a, b) => Number(hc[a].id || a) - Number(hc[b].id || b));

  const skinsByHero = new Map<string, AnyMap[]>();
  for (const sk of Object.values(config.HeroSkinConfig || {}) as AnyMap[]) {
    const hid = String(sk.heroId || '');
    if (!hid) continue;
    if (!skinsByHero.has(hid)) skinsByHero.set(hid, []);
    skinsByHero.get(hid)!.push(sk);
  }

  // Build exact roman -> heroId map for cv_<num>_<roman><k>.mp3 voice lines.
  const romanToHero = new Map<string, string>();
  for (const hid of heroIds) {
    const h = hc[hid];
    const resId = String(h.resId || '');
    const parts = resId.split('_');
    let rom = '';
    if (parts.length >= 3 && parts[0] === 'hero') rom = parts.slice(1, -1).join('_');
    const candidates = [rom, String(h.lihui || '').replace(/_bg$/, '')].filter(Boolean);
    for (const r of candidates) {
      if (!romanToHero.has(r)) romanToHero.set(r, `hero-${hid}`);
    }
  }
  // Second pass resolves collisions: only map roman if unique winner by resId token.
  const romanCandidates = new Map<string, Set<string>>();
  for (const hid of heroIds) {
    const h = hc[hid];
    const parts = String(h.resId || '').split('_');
    if (parts.length >= 3 && parts[0] === 'hero') {
      const rom = parts.slice(1, -1).join('_');
      if (!romanCandidates.has(rom)) romanCandidates.set(rom, new Set());
      romanCandidates.get(rom)!.add(`hero-${hid}`);
    }
  }
  for (const [rom, set] of romanCandidates) {
    if (set.size === 1) romanToHero.set(rom, [...set][0]);
  }

  // Map yuehui_cv sound stems to heroes from dating configs.
  const soundToHeroVoices = new Map<string, { heroCharId: string; label: string }>();
  const registerWelfareVoiceLabels = (tbl: AnyMap) => {
    for (const [hk, groups] of Object.entries(tbl || {})) {
      for (const row of flattenRows(groups)) {
        const snd = String(row.sound || '');
        if (snd && hasSound(snd)) {
          const hid = String(row.heroId || hk);
          if (!soundToHeroVoices.has(snd)) {
            soundToHeroVoices.set(snd, { heroCharId: `hero-${hid}`, label: `约会语音 Lv${row.level ?? ''}` });
          }
        }
      }
    }
  };
  registerWelfareVoiceLabels(config.HeroDatingWelfareSpecialConfig);
  registerWelfareVoiceLabels(config.HeroDatingWelfareConfig);

  const characters: AnyMap[] = [];
  const welcomeBgm = 'bgm_zc';
  const storyBgm = 'bgm01';
  useAudio(welcomeBgm);
  useAudio(storyBgm);

  for (const hk of heroIds) {
    const h = hc[hk];
    const id = `hero-${hk}`;
    const numericId = Number(h.id || hk);
    const name = String(h.name || `英雄 ${hk}`);
    const rarityId = PINZHI_TO_RARITY[String(h.pinzhi || '')] || 'cheng';
    const portraits: AnyMap[] = [];
    const cg: AnyMap[] = [];
    const motions: AnyMap[] = [];
    const voices: AnyMap[] = [];
    const usedPhases = new Set<string>();
    const usedCgFiles = new Set<string>();
    const usedVoiceFiles = new Set<string>();
    let motionSeq = 0;

    const addPhase = (base: string) => {
      let p = base;
      let i = 2;
      while (usedPhases.has(p)) p = `${base}-${i++}`;
      usedPhases.add(p);
      return p;
    };
    const pushPortraitImage = (phaseBase: string, label: string, keyOrPath: unknown) => {
      const file = imgFile(keyOrPath);
      if (!file) return;
      portraits.push({ phase: addPhase(phaseBase), label, file });
    };
    const pushPortraitModel = (phaseBase: string, label: string, modelRef: string, defaultAnim: string, bgKey?: string) => {
      const skelId = addPortraitModel(modelRef, label, defaultAnim, bgKey);
      portraits.push({ phase: addPhase(phaseBase), label, model: skelId });
    };
    const pushCg = (key: unknown, label: string) => {
      const file = imgFile(key);
      if (!file || usedCgFiles.has(file)) return;
      usedCgFiles.add(file);
      cg.push({ file, label });
    };
    const pushVoice = (audioKey: string, label: string, group: string) => {
      if (!audioKey) return;
      const file = assetMap.audios[audioKey]?.f;
      if (!file || usedVoiceFiles.has(file)) return;
      usedVoiceFiles.add(file);
      voices.push({ file, audioKey, label, group });
    };

    // Portraits: live2D-like standing skeleton (lihuiSke in effect group) first, then static illustrations.
    if (h.lihuiSke) {
      const m = useModel('effect', String(h.lihuiSke), { defaultAnim: 'effect' });
      if (m) pushPortraitModel('live', '动态立绘', m.modelRef, 'effect');
    }
    pushPortraitImage('main', '初始立绘', h.lihui);
    pushPortraitImage('divine', '神格立绘', h.divineLiHui);
    pushPortraitImage('half', '半身立绘', h.halfPhoto || h.battleLiHui);

    const skins = (skinsByHero.get(hk) || []).slice().sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
    skins.forEach((sk, si) => {
      const skName = String(sk.name || `皮肤 ${si + 1}`);
      pushPortraitImage(`skin-${si + 1}`, skName, sk.lihui || sk.img_lihui);
      if (sk.dynamicRes) {
        const pfName = String(sk.dynamicRes).replace(/\/+$/, '');
        const m = useModel('effect', pfName, { defaultAnim: 'effect' });
        if (m) {
          const bgKey = useImage(sk.bgRes);
          pushPortraitModel(`skin-live-${si + 1}`, `${skName} · 动态`, m.modelRef, 'effect', bgKey || undefined);
        }
      }
    });

    // CG gallery.
    pushCg(h.lihui, '初始立绘');
    pushCg(h.divineLiHui, '神格立绘');
    pushCg(h.halfPhoto, '半身立绘');
    pushCg(h.battleLiHui, '战斗立绘');
    pushCg(h.heroWinLiHui, '胜利立绘');
    pushCg(h.masterHeadCircleRes, '头像');
    for (const sk of skins) {
      pushCg(sk.lihui || sk.img_lihui, `皮肤 · ${sk.name || ''}`);
      pushCg(sk.bgRes, `皮肤背景 · ${sk.name || ''}`);
      pushCg(sk.img_jianying, `皮肤剪影 · ${sk.name || ''}`);
    }

    // Intimacy CGs and videos.
    const intimacyRows = flattenRows((config.HeroIntimacyStorySpecialConfig || {})[hk]);
    const intimacyVideos: { key: string; poster: string; label: string }[] = [];
    const intimacyStoryRows: AnyMap[] = [];
    for (const r of intimacyRows) {
      const lid = r.id ?? '';
      pushCg(r.lihui, `亲密回忆 ${lid} 星`);
      const poster = useImage(r.lihui);
      const vids = videoNamesFromRow(r, ver.video);
      for (const vk of vids) {
        const vkey = useVideo(vk);
        if (!vkey) continue;
        if (!intimacyVideos.some(v => v.key === vkey)) {
          intimacyVideos.push({ key: vkey, poster, label: `亲密影像 ${lid}` });
          motions.push({
            file: `motion-${numericId}-${++motionSeq}`, kind: 'video', label: `亲密影像 · 好感 ${lid}`,
            video: vkey, bg: poster, poster, animations: [],
          });
        }
        intimacyStoryRows.push({
          name, cg: poster || undefined, video: vkey,
          text: `【亲密回忆 · ${lid} 星 / 親密度 ${r.intimacy || ''}】\n点击画面中央「▶ 播放视频」观看本篇影像（首次播放需自动拉取视频文件）。`,
        });
      }
      if (!vids.length) {
        intimacyStoryRows.push({
          name, cg: poster || undefined,
          text: `【亲密回忆 · ${lid} 星 / 親密度 ${r.intimacy || ''}】`,
        });
      }
    }

    // Dating welfare rows from Special (R18), SpecialTest and base merged by signature.
    const welfareTables = ['HeroDatingWelfareSpecialConfig', 'HeroDatingWelfareSpecialTestConfig', 'HeroDatingWelfareConfig'];
    const seenWelfareRow = new Set<string>();
    const datingStaticRows: AnyMap[] = [];
    const thirdBundleMap = new Map<string, string>(); // bundleBase -> thirdUrl
    const datingVideos = new Set<string>();

    for (const tblName of welfareTables) {
      const tbl = config[tblName] || {};
      const groupVal = tbl[hk];
      if (!groupVal) continue;
      // Preserve level grouping where available.
      const groups = Array.isArray(groupVal) && groupVal.some(Array.isArray) ? groupVal : [flattenRows(groupVal)];
      for (const g of groups) {
        const rows = Array.isArray(g) ? g : flattenRows(g);
        for (const r of rows) {
          const level = Number(r.level || 0);
          const sig = `${level}|${r.idx || 1}|${r.lihui || ''}|${r.resId || ''}|${r.thirdUrl || ''}|${r.sdkResCode || ''}`;
          if (seenWelfareRow.has(sig)) continue;
          seenWelfareRow.add(sig);

          const cgKey = useImage(r.lihui);
          const bgKey = useImage(r.bg) || cgKey;
          const soundKey = useAudio(r.sound);
          const soundText = cleanRichText(r.dlg);
          if (soundKey) pushVoice(soundKey, soundText ? `Lv${level} ${soundText.slice(0, 24)}` : `约会语音 Lv${level}`, '约会语音');

          if (r.thirdUrl && String(r.thirdUrl).startsWith('http')) {
            const bBase = bundleBaseFromUrl(String(r.thirdUrl));
            if (!thirdBundleMap.has(bBase)) thirdBundleMap.set(bBase, String(r.thirdUrl));
          }
          if (level < 4 && cgKey) {
            datingStaticRows.push({ name, cg: cgKey, text: soundText || `デート回顧イラスト Lv${level} (${r.idx || 1})`, voice: soundKey || undefined });
          } else if (r.resId && hasSkeleton('fuli', String(r.resId))) {
            const fm = useModel('fuli', String(r.resId));
            if (fm) {
              pushCg(r.lihui, `デート福利 Lv${level} 原画`);
              if (bgKey) pushCg(r.bg, `デート福利 Lv${level} 背景`);
              motions.push({
                file: `motion-${numericId}-${++motionSeq}`, kind: 'scene', label: `デート動画モデル Lv${level}`,
                modelRef: fm.modelRef, animations: fm.animations,
                effectCnt: Number(r.effectCnt) || fm.animations.filter(a => /^effect\d+$/i.test(a)).length || 1,
                bg: bgKey || undefined,
                lines: soundText || soundKey ? [{ text: soundText || `${name} · Lv${level}`, voice: soundKey || undefined }] : [],
                heroName: name,
              });
              datingStaticRows.push({
                name, model: fm.modelRef, anim: fm.animations.find(a => /^effect/i.test(a)) || 'effect1',
                bg: bgKey || undefined, text: soundText || `【デート特別演出 · Lv${level}】タッチでアニメーションをお楽しみください。`,
                voice: soundKey || undefined,
              });
            }
          }
          for (const v of videoNamesFromRow(r, ver.video)) datingVideos.add(v);
        }
      }
    }
    for (const v of datingVideos) {
      const vkey = useVideo(v);
      if (!vkey) continue;
      motions.push({
        file: `motion-${numericId}-${++motionSeq}`, kind: 'video', label: `デート動画 · ${v.replace('.mp4', '')}`,
        video: vkey, bg: useImage(h.lihui), poster: useImage(h.lihui), animations: [],
      });
      intimacyStoryRows.push({
        name, bg: useImage(h.lihui) || undefined, video: vkey,
        text: `【デート特別動画 · ${v.replace('.mp4', '')}】\n点击中央「▶ 播放视频」播放。`,
      });
    }

    // SD battle skeleton animations as one motion tab.
    if (h.resId && hasSkeleton('hero', String(h.resId))) {
      const bm = useModel('hero', String(h.resId));
      if (bm) {
        motions.push({
          file: `motion-${numericId}-${++motionSeq}`, kind: 'motion', label: '战斗 SD 模型',
          modelRef: bm.modelRef, animations: bm.animations,
          defaultAnimation: bm.animations.includes('stand') ? 'stand' : bm.animations[0],
        });
      }
    }

    // R18 thirdUrl interactive scene motions + stories (rendered first in motions).
    const thirdMotions: AnyMap[] = [];
    const nonThirdMotions = motions.slice();
    const cleanFuli: AnyMap[] = [];
    for (const m of nonThirdMotions) {
      if (m.kind !== 'scene') continue;
      if (cleanFuli.some(x => x.modelRef === m.modelRef)) continue;
      m.label = `デート特別モデル（${cleanFuli.length + 1}）`;
      cleanFuli.push(m);
    }
    const videoAndSd = nonThirdMotions.filter(m => m.kind !== 'scene');

    for (const [bBase, url] of thirdBundleMap) {
      const bundle = thirdBundles[bBase] || thirdBundles[url];
      if (!bundle || typeof bundle !== 'object') continue;
      const stageKeys = Object.keys(bundle).filter(k => bundle[k] && typeof bundle[k] === 'object' && bundle[k].dbbinPath)
        .sort((a, b) => {
          const na = Number(a.split('_').pop()) || 0;
          const nb = Number(b.split('_').pop()) || 0;
          return na - nb || a.localeCompare(b);
        });
      const sceneStoryRows: AnyMap[] = [];
      let stageNo = 0;
      for (const stageKey of stageKeys) {
        stageNo++;
        const st = bundle[stageKey];
        const tm = useThirdModel(bBase, stageKey, st);
        if (!tm) continue;
        const txts: string[] = (Array.isArray(st.txt) ? st.txt : []).map((t: AnyMap) => cleanRichText(t?.content || '')).filter(Boolean);
        const mp3s: string[] = (Array.isArray(st.mp3) ? st.mp3 : []).map((m: AnyMap) => useAudio(m?.path || ''));
        const lines: { text: string; voice?: string }[] = txts.map((t, ti) => ({ text: t, voice: mp3s[ti] || undefined }));
        const effectCnt = Number(st.effectCnt) || tm.animations.length || 1;
        const bgKey = useImage(st.bgPath || '') || useImage(h.lihui);
        if (bgKey) pushCg(st.bgPath || '', `${bBase} 背景`);

        const stageLabel = bBase.replace(/^YH_/, '');
        thirdMotions.push({
          file: `motion-${numericId}-${++motionSeq}`, kind: 'scene',
          label: `R18 ${stageLabel} #${stageNo}`,
          modelRef: tm.modelRef, animations: tm.animations, effectCnt,
          lines, bg: bgKey || undefined, heroName: name,
        });

        const offset = Math.max(1, Math.floor(effectCnt / Math.max(1, lines.length)));
        if (lines.length) {
          lines.forEach((ln, li) => {
            const wanted = effectCnt <= 1 ? 'effect' : `effect${1 + offset * li}`;
            const anims: string[] = tm.animations || [];
            const effectAnim = anims.includes(wanted) ? wanted : (anims.includes('effect') ? 'effect' : (anims[li % Math.max(1, anims.length)] || wanted));
            sceneStoryRows.push({
              name, text: ln.text, model: tm.modelRef, anim: effectAnim,
              bg: bgKey || undefined, voice: ln.voice,
            });
          });
        } else {
          sceneStoryRows.push({
            name, text: `【${bBase} · 阶段 ${stageNo}】动态演出（可在下方动态页签互动切换全部动作）`,
            model: tm.modelRef, anim: tm.animations[0] || 'effect1', bg: bgKey || undefined,
          });
        }
      }
      if (sceneStoryRows.length) {
        addStory({
          id: `h${numericId}-scene-${bBase}`, heroIds: [id], title: `${name} · R18 シーン ${bBase}`,
          category: 'r18-scene', categoryLabel: 'R18 动态场景', bgm: storyBgm, adult: true, rows: sceneStoryRows,
        });
      }
    }

    // Profile / backstory story.
    const backRows: AnyMap[] = [];
    const mainLihuiKey = useImage(h.lihui);
    const noteBg = useImage(h.notebg) || '';
    for (const chunk of splitLongText(h.note, 280)) {
      backRows.push({ name, figure: mainLihuiKey || undefined, bg: noteBg || undefined, text: chunk });
    }
    if (h.birth) {
      backRows.push({ name: `${name} · プロフィール`, figure: mainLihuiKey || undefined, bg: noteBg || undefined, text: cleanRichText(h.birth) + (h.position ? `\n定位：${cleanRichText(h.position)}` : '') });
    }
    const heroLines = Array.from(new Set([h.dlg, h.dialogue, h.guajiDialogue].map(cleanRichText).filter(Boolean)));
    for (const line of heroLines) {
      backRows.push({ name, figure: mainLihuiKey || undefined, bg: noteBg || undefined, text: line });
    }
    for (const [si, sk] of skins.entries()) {
      const skFig = useImage(sk.lihui || sk.img_lihui);
      const skBg = useImage(sk.bgRes);
      if (sk.dlg) backRows.push({ name: `${sk.name || `皮肤${si + 1}`}`, figure: skFig || undefined, bg: skBg || undefined, text: cleanRichText(sk.dlg) });
      for (const chunk of splitLongText(sk.note || sk.desc, 260)) {
        backRows.push({ name: sk.name || `皮肤 ${si + 1}`, figure: skFig || undefined, bg: skBg || undefined, text: chunk });
      }
    }
    addStory({
      id: `h${numericId}-profile`, heroIds: [id], title: `${name} · 背景故事与台词`,
      category: 'backstory', categoryLabel: '角色背景', bgm: welcomeBgm, rows: backRows,
    });

    // Dating static/fuli story.
    if (datingStaticRows.length) {
      addStory({
        id: `h${numericId}-dating`, heroIds: [id], title: `${name} · デート福利回想`,
        category: 'dating', categoryLabel: '约会福利回想', bgm: storyBgm, adult: true,
        rows: datingStaticRows,
      });
    }

    // Intimacy video / CG story.
    if (intimacyStoryRows.length) {
      addStory({
        id: `h${numericId}-intimacy`, heroIds: [id], title: `${name} · 親密回想与视频`,
        category: 'intimacy', categoryLabel: '亲密回想视频', bgm: storyBgm, adult: true,
        rows: intimacyStoryRows,
      });
    }

    // Role voices: mapped cv_* files (exact unique roman) + any lh_* or leftovers handled below on main.
    for (const [stem, info] of soundToHeroVoices) {
      if (info.heroCharId === id) pushVoice(useAudio(stem), info.label, '约会语音');
    }
    for (const fileName of Object.keys(ver.sound || {})) {
      const m = fileName.match(/^cv_(\d+)_([a-z]+)(\d+)\.mp3$/);
      if (!m) continue;
      const targetCharId = romanToHero.get(m[2]);
      // Verify roman uniqueness so a voice is never attributed to the wrong hero.
      const uniqueOwner = [...romanCandidates.entries()].find(([rom]) => rom === m[2])?.[1];
      const isUnique = uniqueOwner ? uniqueOwner.size === 1 && uniqueOwner.has(id) : (romanToHero.get(m[2]) === id);
      if (targetCharId === id && isUnique) {
        pushVoice(useAudio(fileName.replace(/\.mp3$/, '')), `角色语音 ${m[3]}（cv_${m[1]}）`, '角色语音');
      }
    }

    const icon = imgFile(h.smallLihui || h.lihui || h.halfPhoto) || cg[0]?.file || '';
    characters.push({
      id, name, heroId: numericId,
      icon, rarityId, rarityLabel: RARITY_LABELS[rarityId] || '',
      description: [h.position, h.birth ? String(h.birth).split('\n')[0] : ''].filter(Boolean).join(' · '),
      aliases: [hk, h.resId].filter(Boolean).map(String),
      hasDynamicCg: motions.some(m => m.kind === 'scene' || m.kind === 'video') || Boolean(h.lihuiSke),
      cgAvailable: true, voiceAvailable: true, storyAvailable: true,
      portraits, cg, motions: [...thirdMotions, ...videoAndSd.filter(m => m.kind === 'video'), ...cleanFuli, ...videoAndSd.filter(m => m.kind !== 'video')], voices,
      storyIds: Array.from(storyHeroes.get(id) || []),
    });
  }

  // -------------------------------------------------------------------------
  // Overview characters: 世界剧情与探索 (main), 女神祝福剧情 (goddess), 回忆卡图鉴 (cards)
  // -------------------------------------------------------------------------
  const mainStories: string[] = [];
  const pushMainStory = (opts: Parameters<typeof addStory>[0]) => {
    const s = addStory(opts);
    if (s) mainStories.push(s);
    return s;
  };

  // DnfPlotConfig grouped by layerId.
  const dnfGroups = new Map<string, AnyMap[]>();
  const collectDnf = (node: unknown, layerHint: string) => {
    if (Array.isArray(node)) {
      for (const item of node) collectDnf(item, layerHint);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as AnyMap;
    if (Array.isArray(obj.diaText)) {
      const lid = String(obj.layerId ?? layerHint);
      if (!dnfGroups.has(lid)) dnfGroups.set(lid, []);
      dnfGroups.get(lid)!.push(obj);
      return;
    }
    for (const [k, v] of Object.entries(obj)) collectDnf(v, k);
  };
  collectDnf(config.DnfPlotConfig || {}, '');

  for (const [layer, rows] of [...dnfGroups.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    rows.sort((a, b) => Number(a.levelId || 0) - Number(b.levelId || 0) || Number(a.stepId || 0) - Number(b.stepId || 0));
    const lines: AnyMap[] = [];
    for (const r of rows) {
      const txts = (Array.isArray(r.diaText) ? r.diaText : []).map((t: unknown) => Array.isArray(t) ? cleanRichText(t[1]) : cleanRichText(t)).filter(Boolean);
      if (!txts.length) continue;
      const fig = useImage(r.roleRes);
      lines.push({
        name: cleanRichText(r.diaTitle) || '？？？', text: txts.join('\n'),
        figure: fig || undefined, choices: pickChoiceLabels([r]),
      });
    }
    pushMainStory({
      id: `dnf-layer-${layer}`, heroIds: ['main'], title: `异界迷宫剧情 · 区域 ${layer}`,
      category: 'dnf', categoryLabel: '异界迷宫剧情', bgm: storyBgm, rows: lines,
    });
  }

  // JungleExpeditionDialogConfig: group by floor (Math.floor(dialogId/1000)) then chunk 10 dialogues.
  const jungle = Object.values(config.JungleExpeditionDialogConfig || {}) as AnyMap[];
  jungle.sort((a, b) => Number(a.dialogId || 0) - Number(b.dialogId || 0));
  const jungleByFloor = new Map<string, AnyMap[]>();
  for (const j of jungle) {
    if (!Array.isArray(j.text)) continue;
    const fl = String(Math.floor(Number(j.dialogId || 0) / 1000));
    if (!jungleByFloor.has(fl)) jungleByFloor.set(fl, []);
    jungleByFloor.get(fl)!.push(j);
  }
  for (const [fl, items] of [...jungleByFloor.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    for (let i = 0; i < items.length; i += 10) {
      const slice = items.slice(i, i + 10);
      const lines: AnyMap[] = [];
      for (const entry of slice) {
        for (const seg of (entry.text || [])) {
          if (!Array.isArray(seg)) continue;
          const text = cleanRichText(seg[2]);
          if (!text) continue;
          if (/^[（(].*(戦闘|バトル|战斗).*?[）)]$/.test(text)) continue;
          const fig = useImage(seg[1]);
          lines.push({ name: cleanRichText(seg[0]) || 'ナレーション', text, figure: fig || undefined });
        }
      }
      const firstId = slice[0].dialogId;
      const lastId = slice[slice.length - 1].dialogId;
      pushMainStory({
        id: `jungle-${fl}-${firstId}`, heroIds: ['main'], title: `探索剧情 ${firstId}–${lastId}`,
        category: 'jungle', categoryLabel: '秘境探索剧情', bgm: storyBgm, rows: lines,
      });
    }
  }

  // Fair play tutorial dialogue — attach to ラファエル (1038) if present as well as main.
  const fairRows: AnyMap[] = [];
  for (const r of (config.YxActFairPlayDialogueConfig?.['1'] || [])) {
    for (const seg of (r.text || [])) {
      if (!Array.isArray(seg)) continue;
      const t = cleanRichText(seg[2]);
      if (t) fairRows.push({ name: cleanRichText(seg[0]), text: t, figure: useImage(seg[1]) || undefined });
    }
  }
  const fairHeroIds = ['main'];
  const raphael = heroIds.find(hid => String(hc[hid].name || '').includes('ラファエル'));
  if (raphael) fairHeroIds.push(`hero-${raphael}`);
  pushMainStory({
    id: 'fair-raphael-story', heroIds: fairHeroIds, title: '神前競技 · ラファエル剧情',
    category: 'event', categoryLabel: '活动剧情', bgm: welcomeBgm, rows: fairRows,
  });

  // Opening prologue comic + movie (kaichang.mp4).
  const prologueRows: AnyMap[] = [];
  const videoKeyOp = useVideo('kaichang.mp4');
  if (videoKeyOp) {
    prologueRows.push({
      name: 'オープニング', video: videoKeyOp,
      text: '【星霊の契り · 开场动画 OP】\n点击下方中央「▶ 播放视频」观看官方开场动画。',
    });
  }
  const manhuaKeys = Object.keys(dres).filter(k => k.startsWith('kaichang_manhua')).sort();
  manhuaKeys.slice(0, 12).forEach((k, i) => {
    const img = useImage(k);
    if (img) prologueRows.push({ name: `开场漫画 ${i + 1}`, cg: img, text: `开场漫画片段 ${i + 1}（右栏/点击下一句切换，共 ${Math.min(12, manhuaKeys.length)} 幅）` });
  });
  for (const tblName of ['StartSceneRecreateDlgConfig', 'StartSceneEntranceLockDlgConfig', 'StartSceneEntranceOpenDlgConfig']) {
    const vals = Object.values(config[tblName] || {}) as AnyMap[];
    vals.sort((a, b) => Number(a.idx || 0) - Number(b.idx || 0));
    for (const r of vals) {
      const t = cleanRichText(r.desc);
      if (t) prologueRows.push({ name: '序章台詞', text: t + (r.btnText ? `\n【${cleanRichText(r.btnText)}】` : ''), choices: r.btnText ? [cleanRichText(r.btnText)] : undefined });
    }
  }
  pushMainStory({
    id: 'prologue-op-story', heroIds: ['main'], title: '开场序章 · OP动画与漫画',
    category: 'prologue', categoryLabel: '开场序章', bgm: welcomeBgm, rows: prologueRows,
  });

  // Main overview character.
  const mainMotions: AnyMap[] = [];
  if (videoKeyOp) {
    mainMotions.push({ file: 'motion-main-op', kind: 'video', label: '开场 OP 动画', video: videoKeyOp, animations: [] });
  }
  const lafeiModel = useModel('effect', 'lihui_tianshilafeier', { defaultAnim: 'effect' });
  const mainPortraits: AnyMap[] = [];
  if (lafeiModel) mainPortraits.push({ phase: 'main-lafeier', label: 'ラファエル 动态立绘', model: addPortraitModel(lafeiModel.modelRef, 'ラファエル 动态立绘', 'effect') });
  const mainCg: AnyMap[] = [];
  for (const k of Object.keys(dres).filter(x => x.startsWith('kaichang_manhua')).slice(0, 12)) {
    pushCgInto(mainCg, k, `开场漫画 ${k}`);
  }
  function pushCgInto(arr: AnyMap[], key: string, label: string) {
    const f = imgFile(key);
    if (f && !arr.some(x => x.file === f)) arr.push({ file: f, label });
  }

  const mainVoiceItems: AnyMap[] = [];
  const mainVoiceFiles = new Set<string>();
  const pushMainVoice = (stem: string, label: string, group: string) => {
    const ak = useAudio(stem);
    if (!ak) return;
    const file = assetMap.audios[ak].f;
    if (mainVoiceFiles.has(file)) return;
    mainVoiceFiles.add(file);
    mainVoiceItems.push({ file, audioKey: ak, label, group });
  };
  for (const b of BGM_TRACKS) pushMainVoice(b.id, b.label, 'BGM 音乐');
  // Remaining unassigned cv_* and lh_* files for completeness.
  const assignedCvFiles = new Set<string>();
  for (const ch of characters) {
    for (const v of ch.voices || []) assignedCvFiles.add(String(v.audioKey));
  }
  for (const fileName of Object.keys(ver.sound || {}).sort()) {
    if (/^cv_/.test(fileName) || /^lh_/.test(fileName)) {
      const stem = fileName.replace(/\.mp3$/, '');
      if (!assignedCvFiles.has(stem)) pushMainVoice(stem, stem, fileName.startsWith('cv_') ? '角色语音（CV 合集）' : '角色语音（联动·其他）');
    }
  }

  characters.push({
    id: 'main', name: '世界剧情与总览', icon: imgFile('kaichang_manhua1_1') || '',
    rarityId: null, rarityLabel: '', description: '主线迷宫剧情、探索剧本、开场 OP 与漫画、全库 BGM 与角色语音合集',
    hasDynamicCg: true, cgAvailable: true, voiceAvailable: true, storyAvailable: true,
    portraits: mainPortraits, cg: mainCg, motions: mainMotions, voices: mainVoiceItems, storyIds: mainStories,
  });

  // Goddess stories: GoddessBlessStepConfig (6 tasks) + GoddessBlessStageConfig dlg groups.
  const goddessStories: string[] = [];
  const pushGoddessStory = (opts: Parameters<typeof addStory>[0]) => {
    const s = addStory(opts);
    if (s) goddessStories.push(s);
    return s;
  };
  for (const [taskId, arr] of Object.entries(config.GoddessBlessStepConfig || {})) {
    const rows = (Array.isArray(arr) ? arr : []).slice().sort((a, b) => Number(a.step || 0) - Number(b.step || 0));
    const lines: AnyMap[] = [];
    for (const r of rows) {
      const txts = (Array.isArray(r.text) ? r.text : []).map((t: unknown) => Array.isArray(t) ? cleanRichText(t[1]) : cleanRichText(t)).filter(Boolean);
      if (!txts.length) continue;
      const bgKey = useImage(r.bgRes) || useImage('bg_nvshenzhufu_huanmeng');
      const effName = String(r.effectRes || '').replace(/\/+$/, '');
      let modelRef = '';
      if (hasSkeleton('effect', effName)) {
        const m = useModel('effect', effName);
        if (m) modelRef = m.modelRef;
      }
      const figureKey = !modelRef && useImage(effName) ? useImage(effName) : '';
      for (const text of txts) {
        lines.push({
          name: cleanRichText(r.titleText) || 'ラファエル', text, bg: bgKey || undefined,
          model: modelRef || undefined, anim: modelRef ? 'effect' : undefined,
          figure: figureKey || undefined,
        });
      }
    }
    pushGoddessStory({
      id: `goddess-step-${taskId}`, heroIds: ['goddess'], title: `女神祝福 ストーリー 第${taskId}章`,
      category: 'goddess-step', categoryLabel: '女神祝福剧情', bgm: storyBgm, rows: lines,
    });
  }
  const gs = config.GoddessBlessStageConfig || {};
  for (const [gid, arr] of Object.entries(gs)) {
    const rows = (Array.isArray(arr) ? arr : []).filter(r => cleanRichText(r.dlg));
    rows.sort((a, b) => Number(a.stage || 0) - Number(b.stage || 0));
    const lines: AnyMap[] = rows.map(r => ({
      name: '幻夢の女神', text: cleanRichText(r.dlg),
      bg: useImage('bg_nvshenzhufu_huanmeng') || undefined,
      model: lafeiModel ? lafeiModel.modelRef : undefined, anim: 'effect',
    }));
    pushGoddessStory({
      id: `goddess-stage-${gid}`, heroIds: ['goddess'], title: `女神进阶 · 階段组 ${gid}`,
      category: 'goddess-stage', categoryLabel: '女神进阶台词', bgm: welcomeBgm, rows: lines,
    });
  }

  const goddessCg: AnyMap[] = [];
  for (const k of ['bg_nvshenzhufu_huanmeng', 'bg_nvshenzhufu_mingyun', 'bg_nvshenzhufu_shenyan']) {
    pushCgInto(goddessCg, k, k);
  }
  characters.push({
    id: 'goddess', name: '女神祝福剧情', icon: '',
    rarityId: null, rarityLabel: '', description: '幻夢の女神 / ラファエル 女神祝福章节剧情与进阶台词（含动态立绘与背景）',
    hasDynamicCg: Boolean(lafeiModel), cgAvailable: true, voiceAvailable: true, storyAvailable: true,
    portraits: mainPortraits.slice(0, 1), cg: goddessCg, motions: [], voices: [], storyIds: goddessStories,
  });

  // VideoBaseConfig 回忆卡图鉴.
  const cards = (Object.values(config.VideoBaseConfig || {}) as AnyMap[])
    .filter(c => c && (c.desc || c.name))
    .sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
  const cardCg: AnyMap[] = [];
  for (const c of cards) {
    pushCgInto(cardCg, String(c.img || c.resId || ''), `回忆卡 · ${c.name || c.id}`);
  }
  const cardStories: string[] = [];
  for (let i = 0; i < cards.length; i += 16) {
    const slice = cards.slice(i, i + 16);
    const rows: AnyMap[] = slice.map(c => {
      const text = cleanRichText(c.desc);
      const imgKey = useImage(c.img || c.resId);
      return { name: `${c.name || ''}（回忆卡 #${c.id}）`, cg: imgKey || undefined, text: text || String(c.name || '') };
    }).filter(r => r.text);
    const s = addStory({
      id: `cards-${i / 16 + 1}`, heroIds: ['cards'], title: `回忆卡剧情 · 第 ${i / 16 + 1} 辑（${i + 1}–${Math.min(cards.length, i + 16)}）`,
      category: 'card-story', categoryLabel: '回忆卡剧情', bgm: storyBgm, rows,
    });
    if (s) cardStories.push(s);
  }
  characters.push({
    id: 'cards', name: '回忆卡图鉴与剧情', icon: imgFile(cards[0]?.img || 'yp_3008'),
    rarityId: null, rarityLabel: '', description: `${cards.length} 张回忆卡插画与官方日文剧情简介`,
    hasDynamicCg: false, cgAvailable: true, voiceAvailable: true, storyAvailable: true,
    portraits: [], cg: cardCg, motions: [], voices: [], storyIds: cardStories,
  });

  // Refresh storyIds on characters from storyHeroes map (covers hero-attached stories added mid-loop too).
  for (const ch of characters) {
    const set = storyHeroes.get(String(ch.id));
    if (set) ch.storyIds = Array.from(set);
  }

  const indexJson: AnyMap = {
    game: GAME_ID, version,
    generatedAt: new Date().toISOString(),
    characters,
    skeletons,
    stories: storyMeta,
    stats: {
      characters: characters.length,
      heroes: characters.filter(c => String(c.id).startsWith('hero-')).length,
      stories: storyMeta.length,
      portraits: characters.reduce((n, c) => n + (c.portraits || []).length, 0),
      cg: characters.reduce((n, c) => n + (c.cg || []).length, 0),
      motions: characters.reduce((n, c) => n + (c.motions || []).length, 0),
      voices: characters.reduce((n, c) => n + (c.voices || []).length, 0),
      models: Object.keys(assetMap.models).length,
      videos: Object.keys(assetMap.videos).length,
    },
  };

  return { assetMap, indexJson, stories };
}
