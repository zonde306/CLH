import { BGM_TRACKS, QUALITY_TO_RARITY, RARITY_LABELS, RESOURCE_BASE } from './constants.ts';
import type { AnyMap } from './source.ts';

export interface ImageEntry { u: string; f: string }
export interface AudioEntry { u: string; f: string }
export interface VideoEntry { u: string; f: string; name: string; fallbackName?: string }
export interface ModelEntry { ske: string; atlas: string; png: string; dir: string; armature: string; animations: string[] }
export interface AssetMap {
  version: string;
  images: Record<string, ImageEntry>;
  audios: Record<string, AudioEntry>;
  videos: Record<string, VideoEntry>;
  models: Record<string, ModelEntry>;
}

export interface CatalogInput {
  tables: Record<string, AnyMap[]>;
  defaultRes: AnyMap;
  version: string;
}

export interface CompileResult {
  assetMap: AssetMap;
  indexJson: AnyMap;
  stories: Record<string, AnyMap>;
}

const LIST_CATEGORY: Record<string, { category: string; label: string; bg: string }> = {
  tutorial: { category: 'tutorial', label: '新手引导', bg: '0img/203/203_1_bg25.jpg' },
  encounter: { category: 'encounter', label: '遭遇剧情', bg: '0img/203/203_1_bg7.jpg' },
  opening: { category: 'opening', label: '主线剧情', bg: '0img/203/203_1_bg200.jpg' },
};

export function cleanRichText(input: unknown): string {
  return String(input ?? '')
    .replace(/\[[^:[\]]+:(-?\d+):(-?\d+):(-?\d+)\]/g, '')
    .replace(/\[(\d+)[:,](\d+)[:,](\d+)[:,](\d+)\]/g, '')
    .replace(/\[[a-z_]+:[^\]]*\]/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\[br\s*\/?\]/gi, '\n')
    .trim();
}

export function cleanStoryText(input: unknown, colours: string[]): string {
  let text = String(input ?? '');
  text = text.replace(/\{(\d+)\}/g, (all, index: string) => colours[Number(index)] ?? all);
  text = text.replace(/\[br\s*\/?\]/gi, '\n');
  return cleanRichText(text);
}

function splitColumns(raw: unknown): string[] {
  const text = String(raw ?? '').trim();
  return text ? text.split(';').map(s => s.trim()) : [];
}

/** Compile the official tables (hero_list/hero_skin/story/...) into the host's library catalog. */
export function compileCatalog(input: CatalogInput): CompileResult {
  const resources = new Set<string>();
  for (const entry of (input.defaultRes?.resources || [])) {
    if (entry?.url) resources.add(String(entry.url));
  }
  const tables = input.tables || {};
  const version = String(input.version || 'live');

  const assetMap: AssetMap = { version, images: {}, audios: {}, videos: {}, models: {} };
  const skeletons: AnyMap[] = [];
  const skeletonIds = new Set<string>();

  const imageKey = (relPath: string): string => {
    if (!relPath) return '';
    const rel = relPath.startsWith('assets/') ? relPath.slice('assets/'.length) : relPath;
    if (!resources.has(`assets/${rel}`)) return '';
    if (!assetMap.images[rel]) assetMap.images[rel] = { u: `${RESOURCE_BASE}/assets/${rel}`, f: `media/img/${rel}` };
    return rel;
  };
  const localImage = (key: string) => (key ? `media/img/${key}` : '');
  const pickImage = (candidates: string[]): string => {
    for (const c of candidates) {
      const k = imageKey(c);
      if (k) return k;
    }
    return '';
  };

  // ---- audio ----
  const audioUrls = new Map<string, string>();
  for (const url of resources) {
    if (!url.endsWith('.mp3')) continue;
    if (url.startsWith('assets/3sound/eft/cv/')) audioUrls.set(url.slice('assets/3sound/eft/cv/'.length, -4), url);
    else if (url.startsWith('assets/3sound/bg/')) audioUrls.set(url.slice('assets/3sound/bg/'.length, -4), url);
  }
  const ensureAudio = (name: string): string => {
    const raw = String(name || '').trim().replace(/\.mp3$/i, '');
    if (!raw) return '';
    const base = raw.split('/').pop() || '';
    const url = audioUrls.get(base);
    if (!url) return '';
    if (!assetMap.audios[base]) assetMap.audios[base] = { u: `${RESOURCE_BASE}/${url}`, f: `media/audio/${base}.mp3` };
    return base;
  };

  // ---- video (HLS keys) ----
  const ensureVideo = (sdk: string, sdk2: string): string => {
    const clean = (s: string) => String(s || '').replace(/^mp4_#/, '').trim();
    const primary = clean(sdk2) || clean(sdk);
    const fallback = clean(sdk);
    if (!primary) return '';
    const key = `hls:${primary}`;
    if (!assetMap.videos[key]) {
      assetMap.videos[key] = {
        u: key,
        f: `media/video/${primary}.mp4`,
        name: primary,
        fallbackName: fallback && fallback !== primary ? fallback : undefined,
      };
    }
    return key;
  };

  // ---- dragonbones models ----
  const skeCandidates = new Map<string, { ske: string; atlas: string; png: string; priority: number }>();
  for (const url of resources) {
    if (!url.endsWith('_ske.json')) continue;
    const m = /(?:^|\/)([^/]+)_ske\.json$/.exec(url);
    if (!m) continue;
    const name = m[1];
    const atlas = url.replace(/_ske\.json$/, '_tex.json');
    const png = url.replace(/_ske\.json$/, '_tex.png');
    if (!resources.has(atlas) || !resources.has(png)) continue;
    const priority = url.includes('/role1/') ? 0 : 1;
    const prev = skeCandidates.get(name);
    if (!prev || priority < prev.priority) skeCandidates.set(name, { ske: url, atlas, png, priority });
  }
  const addModel = (modelName: string): boolean => {
    if (!modelName) return false;
    if (assetMap.models[modelName]) return true;
    const c = skeCandidates.get(modelName);
    if (!c) return false;
    assetMap.models[modelName] = {
      ske: `${RESOURCE_BASE}/${c.ske}`,
      atlas: `${RESOURCE_BASE}/${c.atlas}`,
      png: `${RESOURCE_BASE}/${c.png}`,
      dir: `media/model/${modelName}`,
      armature: modelName,
      animations: ['daiji'],
    };
    return true;
  };
  const addSkeleton = (modelName: string, label: string, bgKey = ''): string => {
    if (!addModel(modelName)) return '';
    const existing = skeletons.find(s => s.id === modelName);
    if (existing) {
      if (bgKey && !existing.bg) existing.bg = bgKey;
      return modelName;
    }
    skeletonIds.add(modelName);
    const entry: AnyMap = {
      id: modelName, kind: 'portrait', label, modelRef: modelName,
      defaultAnimation: 'daiji', animations: ['daiji'],
    };
    if (bgKey) entry.bg = bgKey;
    skeletons.push(entry);
    return modelName;
  };

  // Static portrait / avatar candidates for a hero pic.
  const iconForPic = (pic: string): string => pickImage([
    `0img/role4/${pic}_4.png`, `0img/role/${pic}.png`, `0img/role5/${pic}_5.png`,
    `0img/role8/${pic}_8.png`, `0img/268/${pic}_268.png`, `0img/role10/${pic}_10.png`,
  ]);
  const staticForPic = (pic: string): string => pickImage([
    `0img/role5/${pic}_5.png`, `0img/role8/${pic}_8.png`, `0img/role4/${pic}_4.png`,
    `0img/role/${pic}.png`, `0img/268/${pic}_268.png`, `0img/role10/${pic}_10.png`,
  ]);
  const bgKeyFor = (name: unknown): string =>
    imageKey(`0img/203/${String(name || '203_1_bg200')}.jpg`) || imageKey('0img/203/203_1_bg200.jpg');

  const heroes = [...(tables.hero_list || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const skins = tables.hero_skin || [];
  const skinsByHero = new Map<string, AnyMap[]>();
  for (const skin of skins) {
    const hid = String(skin.hero_id || '');
    if (!skinsByHero.has(hid)) skinsByHero.set(hid, []);
    skinsByHero.get(hid)!.push(skin);
  }
  const skinLabel = (skin: AnyMap) => (String(skin.initial) === '1' ? '通常' : `衣装 ${skin.id}`);

  // model name (e.g. dongzhuo_l) -> hero card id, used to attach encounter stories.
  const heroIdByModel = new Map<string, string>();
  for (const skin of skins) {
    if (skin.pic) heroIdByModel.set(`${skin.pic}_l`, `hero-${skin.hero_id}`);
  }

  // ---- stories ----
  const storyRowsById = new Map<string, AnyMap[]>();
  for (const row of (tables.story || [])) {
    const sid = String(row.story_id || '');
    if (!sid) continue;
    if (!storyRowsById.has(sid)) storyRowsById.set(sid, []);
    storyRowsById.get(sid)!.push(row);
  }
  const storyIds = [...storyRowsById.keys()].sort((a, b) => Number(a) - Number(b));

  const storiesOut: Record<string, AnyMap> = {};
  const storyMetaList: AnyMap[] = [];
  const mainStoryIds: string[] = [];
  const heroStoryIds = new Map<string, string[]>();
  const allVoiceKeys: string[] = [];
  const voiceLabels = new Map<string, string>();

  for (const sid of storyIds) {
    const rows = storyRowsById.get(sid)!.sort((a, b) => Number(a.id) - Number(b.id));
    const num = Number(sid);
    let kind = 'opening';
    if (num >= 1000 && num < 10000) kind = 'encounter';
    else if (num < 1000) kind = 'tutorial';
    const category = LIST_CATEGORY[kind];
    const bg = imageKey(category.bg) || imageKey('0img/203/203_1_bg200.jpg');

    let owner = 'main';
    if (kind === 'encounter') {
      const npcPic = rows.map(r => String(r.npc_pic || '').trim()).find(p => p && p !== 'guider_npc') || '';
      const heroCard = npcPic ? heroIdByModel.get(npcPic) : '';
      if (heroCard) owner = heroCard;
    }

    const dialogList: AnyMap[] = [];
    const usedVoice = new Set<string>();
    let firstText = '';
    for (const row of rows) {
      const text = cleanStoryText(row.content, splitColumns(row.txt_colour));
      if (!firstText && text) firstText = text.replace(/\s+/g, ' ').slice(0, 18);
      const npcPic = String(row.npc_pic || '').trim();
      let name = cleanRichText(row.npc_name);
      let modelName = '';
      if (npcPic) {
        if (npcPic === 'guider_npc') {
          // The masked guide is one of the three lords; fall back to the first lord model.
          modelName = 'luqie_l';
        } else {
          modelName = npcPic;
        }
        if (name !== 'あなた' && name !== '你' && name !== '主角') {
          if (modelName && addModel(modelName)) {
            // ok
          } else modelName = '';
        } else {
          modelName = '';
        }
      }
      if (!name) name = '';
      const entry: AnyMap = { name, text };
      if (modelName) entry.model = modelName;
      const voiceKey = row.voice ? ensureAudio(String(row.voice)) : '';
      if (voiceKey) {
        entry.voice = voiceKey;
        usedVoice.add(voiceKey);
        if (!allVoiceKeys.includes(voiceKey)) {
          allVoiceKeys.push(voiceKey);
          voiceLabels.set(voiceKey, text.replace(/\s+/g, ' ').slice(0, 26) || voiceKey);
        }
      }
      dialogList.push(entry);
    }
    for (const modelName of new Set(dialogList.map(d => String(d.model || '')).filter(Boolean))) addModel(modelName);

    const id = `story-${sid}`;
    const slug = `s${sid}`;
    const title = `${category.label} ${sid}${firstText ? ` · ${firstText}` : ''}`;
    const meta: AnyMap = {
      id, title, category: category.category, categoryLabel: category.label,
      file: `stories/${slug}.json`, dialogue: dialogList.length,
      voiceTotal: usedVoice.size, videoTotal: 0,
      adult: false, tags: ['内置', '完整'],
    };
    storyMetaList.push(meta);
    storiesOut[slug] = {
      id, title, category: category.category, categoryLabel: category.label,
      bg, bgm: 'snd0', adult: false, model: '', heroIds: [owner], dialogList,
    };
    if (owner === 'main') mainStoryIds.push(id);
    else {
      const arr = heroStoryIds.get(owner) || [];
      arr.push(id);
      heroStoryIds.set(owner, arr);
    }
  }

  const sceneBgs = (tables.assassins_scene || []).map(s => imageKey(`0img/203/${s.pic}.jpg`)).filter(Boolean);
  const videosByRole = new Map<string, AnyMap[]>();
  for (const v of (tables.assassins_video || [])) {
    const rid = String(v.role_id || '');
    if (!videosByRole.has(rid)) videosByRole.set(rid, []);
    videosByRole.get(rid)!.push(v);
  }
  const roleById = new Map<string, AnyMap>();
  for (const r of (tables.assassins_role || [])) roleById.set(String(r.id || ''), r);

  const characters: AnyMap[] = [];

  // ---- heroes ----
  for (const hero of heroes) {
    const hid = String(hero.id);
    const id = `hero-${hid}`;
    const mySkins = (skinsByHero.get(hid) || []).sort((a, b) => Number(a.id) - Number(b.id));
    const initialSkin = mySkins.find(s => String(s.initial) === '1') || mySkins[0] || { pic: hero.pic, id: '0', background: '203_1_bg200' };
    const initialPic = String(initialSkin.pic || hero.pic || '');
    const rarityId = QUALITY_TO_RARITY[String(hero.quality)] || '';
    const iconKey = iconForPic(initialPic);

    const portraits: AnyMap[] = [];
    for (const skin of mySkins) {
      const pic = String(skin.pic || '');
      if (!pic) continue;
      const bgKey = bgKeyFor(skin.background);
      const modelName = `${pic}_l`;
      if (addSkeleton(modelName, `动态立绘 · ${skinLabel(skin)}`, bgKey)) {
        portraits.push({ phase: `dyn-${skin.id}`, label: `动态立绘 · ${skinLabel(skin)}`, model: modelName, downloaded: false });
      }
      const staticKey = staticForPic(pic);
      if (staticKey) {
        portraits.push({ phase: `img-${skin.id}`, label: `静态立绘 · ${skinLabel(skin)}`, file: localImage(staticKey), downloaded: false });
      }
    }

    const cg: AnyMap[] = [];
    const motions: AnyMap[] = [];
    const voices: AnyMap[] = [];
    const role = roleById.get(hid);
    if (role) {
      const vids = (videosByRole.get(hid) || []).sort((a, b) => Number(a.video) - Number(b.video));
      for (const v of vids) {
        const coverKey = pickImage([`0img/tongquet/${v.pic}.png`, `0img/tongquet/${v.pic}.jpg`]);
        if (coverKey) cg.push({ file: localImage(coverKey), label: `夜伽回想 ${v.video} 封面`, downloaded: false });
        const videoKey = ensureVideo(String(v.sdk || ''), String(v.sdk2 || ''));
        if (videoKey) {
          const motion: AnyMap = {
            file: `motion-${hid}-video-${v.video}`, kind: 'video',
            label: `夜伽回想 ${v.video}（親密度 ${v.need_intimate || 0}）`,
            video: videoKey, animations: [], downloaded: false,
          };
          if (coverKey) { motion.poster = coverKey; motion.bg = coverKey; }
          motions.push(motion);
        }
      }
      const modelName = `${initialPic}_l`;
      const modelReady = addModel(modelName);
      const linesOf = (raw: unknown) => String(raw || '').split('|').map(t => cleanRichText(t)).filter(Boolean).map(text => ({ text }));
      const flowers = linesOf(role.flowers_talk);
      const interaction = linesOf(role.interaction_talk);
      const bgA = sceneBgs[0] || imageKey('0img/203/203_1_bg7.jpg');
      const bgB = sceneBgs[1] || imageKey('0img/203/203_1_bg25.jpg');
      if (modelReady && flowers.length) {
        motions.push({
          file: `motion-${hid}-scene-flowers`, kind: 'scene', label: '夜伽互动 · 赠礼台词',
          modelRef: modelName, bg: bgA, heroName: cleanRichText(hero.name),
          lines: flowers, effectCnt: 1, animations: ['daiji'], downloaded: false,
        });
      }
      if (modelReady && interaction.length) {
        motions.push({
          file: `motion-${hid}-scene-interaction`, kind: 'scene', label: '夜伽互动 · 触摸台词',
          modelRef: modelName, bg: bgB, heroName: cleanRichText(hero.name),
          lines: interaction, effectCnt: 1, animations: ['daiji'], downloaded: false,
        });
      }
      for (const line of [...flowers, ...interaction]) {
        if ((line as AnyMap).voice) voices.push({ file: `media/audio/${(line as AnyMap).voice}.mp3`, audioKey: (line as AnyMap).voice, label: cleanRichText((line as AnyMap).text), group: '夜伽互动台词', downloaded: false });
      }
    }

    characters.push({
      id, name: cleanRichText(hero.name), heroId: Number(hid), heroPic: initialPic,
      icon: localImage(iconKey),
      rarityId, rarityLabel: rarityId ? RARITY_LABELS[rarityId] || '' : '',
      description: [cleanRichText(hero.intro), cleanRichText(hero.intro2)].filter(Boolean).join('\n'),
      aliases: [hid, String(hero.pic || ''), ...mySkins.map(s => String(s.pic || ''))].filter(Boolean),
      hasDynamicCg: motions.some(m => m.kind === 'video' || m.kind === 'scene'),
      cgAvailable: true, voiceAvailable: true, storyAvailable: true,
      storyIds: heroStoryIds.get(id) || [],
      portraits, cg, motions, voices,
    });
  }

  // ---- lords ----
  const lordSkins = [...(tables.lord_skin || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const lordModels = new Map<string, string>();
  for (const lord of lordSkins) {
    const lid = String(lord.id);
    const pic = String(lord.pic || '');
    const id = `lord-${lid}`;
    let modelName = '';
    if (addModel(`${pic}_l`)) modelName = `${pic}_l`;
    const bgKey = imageKey('0img/203/203_1_bg200.jpg');
    const iconKey = iconForPic(pic);
    const portraits: AnyMap[] = [];
    if (modelName && addSkeleton(modelName, `动态立绘 · ${cleanRichText(lord.name)}`, bgKey)) {
      portraits.push({ phase: 'dyn', label: `动态立绘 · ${cleanRichText(lord.name)}`, model: modelName, downloaded: false });
    }
    const staticKey = staticForPic(pic);
    if (staticKey) portraits.push({ phase: 'img', label: `静态立绘 · ${cleanRichText(lord.name)}`, file: localImage(staticKey), downloaded: false });

    const chapters = (tables.lord_chapter || []).filter(c => String(c.lord_id) === lid).sort((a, b) => Number(a.chapter) - Number(b.chapter));
    const cg: AnyMap[] = [];
    const motions: AnyMap[] = [];
    for (const c of chapters) {
      const coverKey = pickImage([`0img/lordChapter/${c.pic}.jpg`, `0img/lordChapter/${c.pic}.png`]);
      if (coverKey) cg.push({ file: localImage(coverKey), label: `第 ${c.chapter} 章封面`, downloaded: false });
      const videoKey = ensureVideo(String(c.sdk || ''), String(c.sdk2 || ''));
      if (videoKey) {
        const motion: AnyMap = {
          file: `motion-lord-${lid}-ch-${c.chapter}`, kind: 'video',
          label: `第 ${c.chapter} 章回想`, video: videoKey, animations: [], downloaded: false,
        };
        if (coverKey) { motion.poster = coverKey; motion.bg = coverKey; }
        motions.push(motion);
      }
    }
    const voices: AnyMap[] = [];
    for (const [voiceField, textField] of [['voice1', 'txt1'], ['voice2', 'txt2']] as const) {
      const vk = ensureAudio(String((lord as AnyMap)[voiceField] || ''));
      if (vk) {
        const label = cleanRichText((lord as AnyMap)[textField]) || `语音 ${voiceField}`;
        voices.push({ file: `media/audio/${vk}.mp3`, audioKey: vk, label, group: '领主语音', downloaded: false });
        if (!allVoiceKeys.includes(vk)) { allVoiceKeys.push(vk); voiceLabels.set(vk, label.slice(0, 26)); }
      }
    }
    characters.push({
      id, name: cleanRichText(lord.name), lordId: Number(lid), icon: localImage(iconKey),
      rarityId: 'cai', rarityLabel: '彩',
      description: [cleanRichText(lord.txt1), cleanRichText(lord.txt2)].filter(Boolean).join('\n'),
      aliases: [lid, pic].filter(Boolean),
      hasDynamicCg: motions.length > 0,
      cgAvailable: true, voiceAvailable: true, storyAvailable: true,
      storyIds: [], portraits, cg, motions, voices,
    });
    lordModels.set(lid, modelName);
  }

  // ---- main (world stories + all voices / BGM) ----
  const mainIcon = localImage(iconForPic(String(lordSkins[0]?.pic || 'luqie')));
  const mainPortraits: AnyMap[] = [];
  for (const lord of lordSkins) {
    const lid = String(lord.id);
    const modelName = lordModels.get(lid) || '';
    if (modelName && addSkeleton(modelName, `动态立绘 · ${cleanRichText(lord.name)}`, imageKey('0img/203/203_1_bg200.jpg'))) {
      mainPortraits.push({ phase: `lord-${lid}`, label: `${cleanRichText(lord.name)} 动态立绘`, model: modelName, downloaded: false });
    }
  }
  const mainVoices: AnyMap[] = [];
  for (const vk of allVoiceKeys) {
    mainVoices.push({ file: `media/audio/${vk}.mp3`, audioKey: vk, label: voiceLabels.get(vk) || vk, group: '剧情语音', downloaded: false });
  }
  for (const track of BGM_TRACKS) {
    const vk = ensureAudio(track.id);
    if (vk) mainVoices.push({ file: `media/audio/${vk}.mp3`, audioKey: vk, label: track.label, group: 'BGM', downloaded: false });
  }
  characters.unshift({
    id: 'main', name: '世界剧情与总览', icon: mainIcon,
    rarityId: null, rarityLabel: '',
    description: '主线剧情、新手引导与遭遇故事；包含全游戏剧情语音与 BGM。',
    aliases: ['all', 'story', 'stories'],
    hasDynamicCg: false, cgAvailable: true, voiceAvailable: true, storyAvailable: true,
    storyIds: mainStoryIds, portraits: mainPortraits, cg: [], motions: [], voices: mainVoices,
  });

  const stats = {
    characters: characters.length,
    heroes: heroes.length,
    lords: lordSkins.length,
    skins: skins.length,
    skeletons: skeletons.length,
    stories: storyMetaList.length,
    storyLines: storyMetaList.reduce((n, s) => n + Number(s.dialogue || 0), 0),
    images: Object.keys(assetMap.images).length,
    audios: Object.keys(assetMap.audios).length,
    videos: Object.keys(assetMap.videos).length,
    models: Object.keys(assetMap.models).length,
  };

  const indexJson: AnyMap = {
    game: 'interx',
    version,
    generatedAt: new Date().toISOString(),
    characters,
    skeletons,
    stories: storyMetaList,
    stats,
  };

  return { assetMap, indexJson, stories: storiesOut };
}
