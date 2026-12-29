import { BGM_TRACKS, CDN_BASE, defaultPackageUrls, defaultRawPackageUrls } from './constants.ts';
import { parseIntList } from './tables.ts';
import type { AnyMap } from './source.ts';

export interface CompileInput {
  tables: Record<string, AnyMap[]>;
  lang: Record<string, string>;
  manifest: AnyMap;
  rawVideos: Array<{ path: string; hash: string; size: number }>;
  packageVersion?: string;
  rawVersion?: string;
  rawManifestVersion?: string;
}

const DETAIL_PREFIX = 'Assets/GameData/Sprite/Jp/Hero/Detail/';
const AVATAR_PREFIX = 'Assets/GameData/Sprite/Jp/Hero/Avatar/';
const BG_PREFIX = 'Assets/GameData/Sprite/Jp/BackGround/';
const INTERLUDE_PREFIX = 'Assets/GameData/Sprite/Jp/Mission/Interlude/';
const LOTTERY_SHOW_PREFIX = 'Assets/GameData/Sprite/Jp/LotteryBg/Show/';

export function cleanText(raw: unknown): string {
  return String(raw == null ? '' : raw)
    .replace(/\\n/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\[\/?(?:color|size|b|i|u|font)(?:=[^\]]*)?\]/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function baseName(assetPath: string): string {
  return assetPath.slice(assetPath.lastIndexOf('/') + 1);
}
function stemOf(assetPath: string): string {
  const b = baseName(assetPath);
  const dot = b.lastIndexOf('.');
  return dot >= 0 ? b.slice(0, dot) : b;
}

export function compileCatalog(input: CompileInput) {
  const { tables, lang, manifest, rawVideos } = input;
  const packageVersion = input.packageVersion || manifest.PackageVersion || '0.1.12.21.1100';
  const rawVersion = input.rawVersion || '0.0.8.20.1100';
  const pkgUrls = defaultPackageUrls(packageVersion);
  const rawUrls = defaultRawPackageUrls(rawVersion);

  const assetList: AnyMap[] = manifest.AssetList || [];
  const bundleList: AnyMap[] = manifest.BundleList || [];
  const assetByPath = new Map<string, AnyMap>();
  const assetByLowerPath = new Map<string, AnyMap>();
  for (const a of assetList) {
    assetByPath.set(a.AssetPath, a);
    assetByLowerPath.set(String(a.AssetPath).toLowerCase(), a);
  }
  const bundleForAsset = (a: AnyMap): AnyMap | null => {
    const id = Number(a.BundleID);
    return bundleList[id] || null;
  };
  const findAssetCaseInsensitive = (pathLower: string) => assetByLowerPath.get(pathLower.toLowerCase()) || null;
  const findAudioAsset = (relPathLower: string) => findAssetCaseInsensitive(`Assets/GameData/Audio/${relPathLower}`);

  // Which backdrops do story rows reference?
  const dialogs: AnyMap[] = tables.SysDialogData || [];
  const bgStemsRef = new Set<string>();
  for (const d of dialogs) {
    const bg = String(d.Bg || '').trim();
    if (bg) bgStemsRef.add(bg.toLowerCase());
  }

  const images: Record<string, AnyMap> = {}; // key = AssetPath
  const addImageAsset = (a: AnyMap, localRel: string) => {
    const b = bundleForAsset(a);
    if (!b) return;
    const stem = stemOf(a.AssetPath);
    images[a.AssetPath] = {
      u: pkgUrls.bundleUrl(b.FileHash),
      f: localRel,
      n: stem,
      hash: b.FileHash,
      size: Number(b.FileSize) || 0,
      bundle: b.BundleName,
    };
  };

  // 1) All hero detail portraits + all hero avatar icons + referenced backdrops + event CGs
  for (const a of assetList) {
    const p = a.AssetPath as string;
    const lower = p.toLowerCase();
    if (lower.startsWith(DETAIL_PREFIX.toLowerCase()) && lower.endsWith('.png')) {
      addImageAsset(a, `media/portrait/${baseName(p)}`);
    } else if (lower.startsWith(AVATAR_PREFIX.toLowerCase()) && lower.endsWith('.png')) {
      addImageAsset(a, `media/icon/${baseName(p)}`);
    } else if (lower.startsWith(BG_PREFIX.toLowerCase())) {
      const stem = stemOf(p).toLowerCase();
      if (bgStemsRef.has(stem)) addImageAsset(a, `media/bg/${baseName(p).replace(/\.png$/i, '.jpg')}`);
    } else if (lower.startsWith(INTERLUDE_PREFIX.toLowerCase()) && lower.endsWith('.png')) {
      addImageAsset(a, `media/cg/${lower.includes('/interlude/portrait/') ? 'InterludeP_' : 'Interlude_'}${baseName(p)}`);
    } else if (lower.startsWith(LOTTERY_SHOW_PREFIX.toLowerCase()) && lower.endsWith('.png')) {
      addImageAsset(a, `media/cg/Lottery_${baseName(p)}`);
    }
  }

  const imageKeyByDetailStem = (stem: string): string => {
    const key = `${DETAIL_PREFIX}${stem}.png`;
    return images[key] ? key : '';
  };
  const bgKeyByName = (name: string): string => {
    const lower = name.trim().toLowerCase();
    if (!lower) return '';
    for (const prefix of [BG_PREFIX]) {
      const target = `${prefix}${lower}.jpg`.toLowerCase();
      for (const k of Object.keys(images)) if (k.toLowerCase() === target) return k;
      const targetPng = `${prefix}${lower}.png`.toLowerCase();
      for (const k of Object.keys(images)) if (k.toLowerCase() === targetPng) return k;
    }
    return '';
  };

  // 2) Voices (all Hero/Jp clips in one bundle) and BGM tracks
  const audios: Record<string, AnyMap> = {};
  for (const a of assetList) {
    const p: string = a.AssetPath;
    const lower = p.toLowerCase();
    if (lower.startsWith('assets/gamedata/audio/hero/jp/'.toLowerCase()) && lower.endsWith('.wav')) {
      const b = bundleForAsset(a);
      if (!b) continue;
      const stem = stemOf(p);
      audios[stem] = {
        u: pkgUrls.bundleUrl(b.FileHash),
        f: `media/audio/${stem}.m4a`,
        n: stem,
        clip: stem,
        hash: b.FileHash,
        size: Number(b.FileSize) || 0,
        bundle: b.BundleName,
      };
    }
  }
  // Map story Audio references (trimmed) case-insensitively onto clip stems
  const audioKeyByLowerStem = new Map<string, string>();
  for (const key of Object.keys(audios)) audioKeyByLowerStem.set(key.toLowerCase(), key);
  const resolveVoiceKey = (rawAudio: unknown): string => {
    const v = String(rawAudio || '').trim();
    if (!v) return '';
    if (audios[v]) return v;
    return audioKeyByLowerStem.get(v.toLowerCase()) || '';
  };

  for (const track of BGM_TRACKS) {
    const a = findAudioAsset(`wwise/sfx/${track.fileName.toLowerCase()}`);
    if (!a) continue;
    const b = bundleForAsset(a);
    if (!b) continue;
    const stem = stemOf(track.fileName);
    audios[track.key] = {
      u: pkgUrls.bundleUrl(b.FileHash),
      f: `media/bgm/${stem}.m4a`,
      n: stem,
      clip: stem,
      hash: b.FileHash,
      size: Number(b.FileSize) || 0,
      bundle: b.BundleName,
    };
  }

  // 3) MP4 videos from RawPackage
  const videos: Record<string, AnyMap> = {};
  const wantedVideo = (p: string) => p.startsWith('Assets/GameData/Video/Hero/Jp/') || p.endsWith('/OpenStory.mp4') || p.endsWith('/Pv.mp4') || p.endsWith('/Lottery/Jp/Lottery.mp4');
  for (const v of rawVideos) {
    if (!wantedVideo(v.path)) continue;
    videos[v.path] = {
      u: rawUrls.videoUrl(v.hash),
      f: `media/video/${baseName(v.path)}`,
      hash: v.hash,
      size: v.size,
      path: v.path,
    };
  }

  // Avatars lookup
  const avatars = new Map<number, AnyMap>();
  for (const av of tables.SysAvatarData || []) {
    const id = Number(av.AvatarID);
    const icon = av.Icon;
    const name = cleanText(lang[`SAvatar${id}Name`] || lang[`SHero${id}Name`] || '');
    avatars.set(id, { AvatarID: id, Icon: icon, name });
  }

  // Default protagonist avatar for "Role" lines: prefer 貂蝉 Icon=11 if available, else first hero portrait
  const plotIcon: number | string = imageKeyByDetailStem('11') ? 11 : 1;
  const plotName = '主公';
  const portraitKey = (icon: number | string, faceId = 0): string => {
    if (!icon) return '';
    if (faceId > 0) {
      const fKey = imageKeyByDetailStem(`${icon}_${faceId}`);
      if (fKey) return fKey;
    }
    const base = imageKeyByDetailStem(String(icon));
    if (base) return base;
    return '';
  };

  const factions: AnyMap[] = (tables.SysFactionData || []).filter(f => String(f.JPName || '').trim() && parseIntList(f.StoryGroupID).length > 0);
  const defaultFaction = factions[0] || { FactionID: 1, JPName: '', ChiefID: 1 };
  const chiefAvatar = (faction: AnyMap) => avatars.get(Number(faction.ChiefID)) || { Icon: 1, name: cleanText(lang[`SHero${faction.ChiefID}Name`] || '') || '君主' };
  const chiefHeroName = (faction: AnyMap) => cleanText(lang[`SHero${faction.ChiefID}Name`] || '') || chiefAvatar(faction).name || '君主';

  const dialogById = new Map<number, AnyMap>();
  for (const d of dialogs) dialogById.set(Number(d.DialogID), d);
  const groupById = new Map<number, AnyMap>();
  for (const g of tables.SysDialogGroupData || []) groupById.set(Number(g.DialogGroupID), g);

  interface SlotState { bgKey: string; bgm: string; }

  function buildRow(d: AnyMap, faction: AnyMap, state: SlotState): AnyMap {
    const bgRaw = String(d.Bg || '').trim();
    if (bgRaw) {
      const bgK = bgKeyByName(bgRaw);
      if (bgK) state.bgKey = bgK;
      if (bgRaw === 'Story1') state.bgm = 'bgm:Interior';
      else if (bgRaw === 'Story2' || bgRaw === 'Story3') state.bgm = 'bgm:Map';
    }
    const primaryRight = Number(d.Pos) === 1;
    let leftKey = '', rightKey = '';
    let speakerName = '';
    const putSlot = (isRight: boolean, imgKey: string) => { if (isRight) rightKey = imgKey; else leftKey = imgKey; };
    const params = String(d.Params || '');
    const npcId = Number(d.NPCID || 0);
    const sNpcId = Number(d.SNPCID || 0);
    const chief = chiefAvatar(faction);
    const faceId = Number(d.FaceID || 0);

    if (params === 'Npc') {
      if (npcId > 0 || npcId === -1) {
        const av = npcId === -1 ? { Icon: chief.Icon, name: cleanText(lang[`SHero${faction.ChiefID}Name`] || '') || chief.name } : (avatars.get(npcId) || { Icon: npcId, name: cleanText(lang[`SAvatar${npcId}Name`] || '') });
        const pImg = portraitKey(av.Icon, faceId);
        putSlot(primaryRight, pImg);
        speakerName = av.name || '';
        if (sNpcId > 0 || sNpcId === -1) {
          const sAv = sNpcId === -1 ? { Icon: plotIcon, name: plotName } : (avatars.get(sNpcId) || { Icon: sNpcId, name: '' });
          putSlot(!primaryRight, portraitKey(sAv.Icon, 0));
        }
      } else {
        speakerName = npcId === -2 ? '案内' : '';
      }
    } else {
      speakerName = plotName;
      putSlot(primaryRight, portraitKey(plotIcon, 0));
      if (sNpcId > 0 || sNpcId === -1) {
        const sAv = sNpcId === -1 ? chief : (avatars.get(sNpcId) || { Icon: sNpcId, name: '' });
        putSlot(!primaryRight, portraitKey(sAv.Icon, 0));
      }
    }

    const rawLine = cleanText(lang[`SDialog${d.DialogID}Content`] || '');
    const text = rawLine.replace(/\{RoleName\}/g, plotName).replace(/\{ChiefName\}/g, chiefHeroName(faction));
    const voiceKey = resolveVoiceKey(d.Audio);
    return {
      id: Number(d.DialogID),
      name: speakerName,
      text,
      bg: state.bgKey,
      left: leftKey,
      right: rightKey,
      cg: '',
      voice: voiceKey,
      bgm: state.bgm,
    };
  }

  const defaultBgKey = bgKeyByName('Story1') || bgKeyByName('Story2') || Object.keys(images).find(k => k.includes('/BackGround/')) || '';

  const groupIdsFor = (g: AnyMap): number[] => {
    const jp = parseIntList(g.JPList);
    return jp.length ? jp : parseIntList(g.List);
  };

  const storiesOut: AnyMap[] = []; // { meta, data, avatarIds: Set<number>, heroIcons: Set<number> }
  const makeStoryFile = (id: string, title: string, category: string, categoryLabel: string, rows: AnyMap[], extraTags: string[] = []) => {
    const mediaImages: Record<string, string> = {};
    const mediaAudio: Record<string, string> = {};
    let voiceTotal = 0;
    const avatarIds = new Set<number>();
    for (const r of rows) {
      for (const ik of [r.bg, r.left, r.right, r.cg]) if (ik && images[ik]) mediaImages[ik] = images[ik].f;
      if (r.voice && audios[r.voice]) { mediaAudio[r.voice] = audios[r.voice].f; voiceTotal++; }
      if (r.bgm && audios[r.bgm]) mediaAudio[r.bgm] = audios[r.bgm].f;
    }
    // Also collect avatar IDs from source rows via row.id lookup
    for (const r of rows) {
      const d = dialogById.get(Number(r.id));
      if (!d) continue;
      if (Number(d.NPCID) > 0) avatarIds.add(Number(d.NPCID));
      if (Number(d.SNPCID) > 0) avatarIds.add(Number(d.SNPCID));
    }
    const meta = {
      id,
      title,
      category,
      categoryLabel,
      file: `stories/${id}.json`,
      dialogue: rows.length,
      voiceTotal,
      downloaded: true,
      complete: true,
      tags: ['内置', '完整', ...extraTags],
      builtIn: true,
    };
    const data = {
      id,
      title,
      category,
      bgm: 'bgm:Interior',
      bg: defaultBgKey,
      dialogList: rows,
      media: { images: mediaImages, audio: mediaAudio },
    };
    storiesOut.push({ meta, data, avatarIds });
  };

  const appendGroupRows = (rows: AnyMap[], groupId: number, faction: AnyMap, state: SlotState) => {
    const g = groupById.get(Number(groupId));
    if (!g) return;
    for (const did of groupIdsFor(g)) {
      const d = dialogById.get(Number(did));
      if (!d) continue;
      const row = buildRow(d, faction, state);
      if (!row.text && !row.left && !row.right) continue;
      rows.push(row);
    }
  };

  // A) Faction stories (with official -1 name card markers)
  const factionChiefIconByStoryId = new Map<string, string>();
  for (const f of factions) {
    const chief = chiefAvatar(f);
    factionChiefIconByStoryId.set(`faction-${f.FactionID}`, String(chief.Icon));
  }
  for (const f of factions) {
    const ids = parseIntList(f.StoryGroupID);
    const rows: AnyMap[] = [];
    const state: SlotState = { bgKey: defaultBgKey, bgm: 'bgm:Interior' };
    let chapterMark = 0;
    for (const gid of ids) {
      if (gid === -1) {
        chapterMark++;
        rows.push({
          id: -f.FactionID * 1000 - chapterMark,
          name: f.JPName,
          text: '',
          titleCard: `${f.JPName}`,
          bg: bgKeyByName('Story2') || defaultBgKey,
          left: '',
          right: '',
          cg: '',
          voice: '',
          bgm: 'bgm:Map',
        });
        state.bgm = 'bgm:Map';
      } else {
        appendGroupRows(rows, gid, f, state);
      }
    }
    makeStoryFile(`faction-${f.FactionID}`, `${f.JPName}・勢力物語`, 'faction', '势力主线', rows, [String(f.JPName)]);
  }

  // B) Main chapter stories from SysTaskSerialData
  const chapters = (tables.SysTaskSerialData || []).filter(t => parseIntList(t.StoryDialog).length > 0)
    .sort((a, b) => Number(a.OrderID || a.TaskSerialID) - Number(b.OrderID || b.TaskSerialID));
  const interludeKeyFor = (taskId: number): string => {
    const target = `${INTERLUDE_PREFIX}${taskId}.png`.toLowerCase();
    for (const k of Object.keys(images)) if (k.toLowerCase() === target) return k;
    return '';
  };
  for (const t of chapters) {
    const tid = Number(t.TaskSerialID);
    const title = cleanText(lang[`STaskSerial${tid}Name`] || '') || `主線第${t.OrderID || tid}章`;
    const rows: AnyMap[] = [];
    const state: SlotState = { bgKey: defaultBgKey, bgm: 'bgm:Map' };
    const interKey = interludeKeyFor(tid);
    rows.push({
      id: -100000 - tid,
      name: title,
      text: cleanText(lang[`STaskSerial${tid}Desc`] || ''),
      titleCard: title,
      bg: defaultBgKey,
      left: '',
      right: '',
      cg: interKey,
      voice: '',
      bgm: 'bgm:Map',
    });
    for (const gid of parseIntList(t.StoryDialog)) appendGroupRows(rows, gid, defaultFaction, state);
    makeStoryFile(`chapter-${tid}`, title, 'chapter', '主线章节', rows, ['主线']);
  }

  // C) All remaining dialog groups as 对话篇章
  for (const g of tables.SysDialogGroupData || []) {
    const gid = Number(g.DialogGroupID);
    const rows: AnyMap[] = [];
    const state: SlotState = { bgKey: defaultBgKey, bgm: 'bgm:Interior' };
    for (const did of groupIdsFor(g)) {
      const d = dialogById.get(Number(did));
      if (!d) continue;
      const row = buildRow(d, defaultFaction, state);
      if (!row.text) continue;
      rows.push(row);
    }
    if (!rows.length) continue;
    const first = rows.find(r => r.text) || rows[0];
    const preview = String(first.text || '').replace(/\s+/g, '').slice(0, 16);
    const title = first.name && first.name !== '案内' ? `${first.name}｜${preview}${String(first.text).length > 16 ? '…' : ''}` : `篇章 ${gid}｜${preview}${String(first.text).length > 16 ? '…' : ''}`;
    makeStoryFile(`group-${gid}`, title, 'group', '对话篇章', rows);
  }

  // Character construction: real heroines with Detail portrait and a proper name
  const avatarToHeroIcon = new Map<number, string>();
  const iconToHeroId = new Map<string, string>();
  const heroRawRows = (tables.SysHeroData || []).slice().sort((a, b) => Number(a.HeroID) - Number(b.HeroID));
  const heroEntries: Array<{ h: AnyMap; icon: number | string; name: string }> = [];
  const usedIcons = new Set<string>();
  for (const h of heroRawRows) {
    const av = avatars.get(Number(h.AvatarID));
    const icon = av ? av.Icon : h.AvatarID;
    const baseK = imageKeyByDetailStem(String(icon));
    if (!baseK) continue;
    const name = cleanText(lang[`SHero${h.HeroID}Name`] || '') || cleanText(lang[`SAvatar${h.AvatarID}Name`] || '');
    if (!name || name === '校尉') continue;
    if (usedIcons.has(String(icon))) continue;
    usedIcons.add(String(icon));
    iconToHeroId.set(String(icon), `hero-${h.HeroID}`);
    heroEntries.push({ h, icon, name });
  }
  for (const [avId, av] of avatars) {
    const i2h = iconToHeroId.get(String(av.Icon));
    if (i2h) avatarToHeroIcon.set(avId, String(av.Icon));
  }

  // Pre-group portrait keys by icon for fast lookup
  const portraitKeysByIcon = new Map<string, Array<{ suffix: number; key: string }>>();
  for (const k of Object.keys(images)) {
    if (!k.startsWith(DETAIL_PREFIX)) continue;
    const stem = stemOf(k);
    const m = /^(\d+)(?:_(\d+))?$/.exec(stem);
    if (!m) continue;
    const icon = m[1];
    const suffix = m[2] ? Number(m[2]) : 0;
    const arr = portraitKeysByIcon.get(icon) || [];
    arr.push({ suffix, key: k });
    portraitKeysByIcon.set(icon, arr);
  }
  for (const arr of portraitKeysByIcon.values()) arr.sort((a, b) => a.suffix - b.suffix);

  const showCgByIcon = new Map<string, string>();
  for (const k of Object.keys(images)) {
    if (k.startsWith(LOTTERY_SHOW_PREFIX)) showCgByIcon.set(stemOf(k), k);
  }

  const storiesMeta = storiesOut.map(s => s.meta);
  const allStoryIds = storiesMeta.map(s => s.id);

  // Story hero icon sets for CG/story linking
  const storyIcons = new Map<string, Set<string>>();
  for (const s of storiesOut) {
    const set = new Set<string>();
    for (const avId of s.avatarIds) {
      const av = avatars.get(avId);
      if (av && iconToHeroId.has(String(av.Icon))) set.add(String(av.Icon));
    }
    storyIcons.set(s.meta.id, set);
  }

  const characters: AnyMap[] = [];
  const buildCharacterStories = (storyIds: string[]) => storyIds;

  // Overview entry first
  const mainPortraitKeys = ['1', '2', '11', '31', '74', '85'].map(ic => portraitKey(ic, 0)).filter(Boolean);
  const mainPortraits = mainPortraitKeys.map((k, i) => ({ phase: `main-p-${i}`, label: `代表立绘 ${i + 1}`, file: images[k].f }));
  const mainCg: AnyMap[] = [];
  for (const k of Object.keys(images)) {
    if (k.startsWith(INTERLUDE_PREFIX)) mainCg.push({ file: images[k].f, label: `事件 CG ${stemOf(k)}`, downloaded: true });
  }
  for (const k of Object.keys(images)) {
    if (k.startsWith(LOTTERY_SHOW_PREFIX)) mainCg.push({ file: images[k].f, label: `招募展示 CG ${stemOf(k)}`, downloaded: true });
  }
  for (const k of Object.keys(images)) {
    if (k.includes('/BackGround/Story') && Number(stemOf(k).replace(/^Story/i, '')) >= 1000) {
      mainCg.push({ file: images[k].f, label: `剧情 CG ${stemOf(k)}`, downloaded: true });
    }
  }
  const mainMotions: AnyMap[] = [];
  for (const vp of ['Assets/GameData/Video/OpenStory.mp4', 'Assets/GameData/Video/Pv.mp4', 'Assets/GameData/Video/Lottery/Jp/Lottery.mp4']) {
    if (videos[vp]) mainMotions.push({ file: `motion-main-${stemOf(vp)}`, kind: 'video', label: vp.endsWith('OpenStory.mp4') ? '开场剧情动画（OpenStory）' : vp.endsWith('Pv.mp4') ? '官方宣传 PV' : '招募动画（Lottery）', video: vp, animations: [], downloaded: true });
  }
  const mainVoices: AnyMap[] = [];
  for (const track of BGM_TRACKS) {
    if (audios[track.key]) mainVoices.push({ file: audios[track.key].f, audioKey: track.key, label: track.label, group: '背景音乐 BGM', downloaded: true });
  }
  for (const t of Object.keys(audios).filter(k => k.endsWith('_N1')).slice(0, 24)) {
    mainVoices.push({ file: audios[t].f, audioKey: t, label: `角色语音 ${t}`, group: '角色语音', downloaded: true });
  }
  characters.push({
    id: 'main',
    name: '恋華煌姫・总览',
    icon: mainPortraits[0]?.file || '',
    rarityId: null,
    rarityLabel: '',
    collected: true,
    description: '游戏总览入口：收录全部 6 大势力主线剧情、13 章主线篇章、全部对话小剧场，以及事件 CG、招募立绘 CG、BGM、角色语音与开场/宣传视频。',
    portraits: mainPortraits,
    cg: mainCg,
    motions: mainMotions,
    voices: mainVoices,
    storyIds: allStoryIds,
    stories: allStoryIds,
    hasDynamicCg: mainMotions.length > 0,
    storyAvailable: true, cgAvailable: true, voiceAvailable: true,
  });

  for (const { h, icon, name } of heroEntries) {
    const hid = Number(h.HeroID);
    const id = `hero-${hid}`;
    const iconStr = String(icon);
    const pKeys = portraitKeysByIcon.get(iconStr) || [];
    const portraits = pKeys.map(({ suffix, key }) => ({
      phase: `p-${key.slice(DETAIL_PREFIX.length)}`,
      label: suffix === 0 ? '默认立绘' : `差分立绘 ${suffix}`,
      file: images[key].f,
    }));
    const iconPath = images[`${AVATAR_PREFIX}${iconStr}.png`] ? images[`${AVATAR_PREFIX}${iconStr}.png`].f : portraits[0].file;

    // CG: lottery show splash for this icon + chapter interlude CGs of chapters featuring this heroine
    const cg: AnyMap[] = [];
    const usedCgFiles = new Set<string>();
    const pushCg = (file: string, label: string) => { if (file && !usedCgFiles.has(file)) { usedCgFiles.add(file); cg.push({ file, label, downloaded: true }); } };
    const showKey = showCgByIcon.get(iconStr);
    if (showKey) pushCg(images[showKey].f, '招募展示立绘 CG');
    for (const t of chapters) {
      const storyId = `chapter-${t.TaskSerialID}`;
      const set = storyIcons.get(storyId);
      if (set && set.has(iconStr)) {
        const ik = interludeKeyFor(Number(t.TaskSerialID));
        if (ik) pushCg(images[ik].f, `${cleanText(lang[`STaskSerial${t.TaskSerialID}Name`] || '') || '主线章节'} · 幕间 CG`);
      }
    }

    // Motions: per-hero MP4 videos
    const motions: AnyMap[] = [];
    for (const idx of [1, 2]) {
      const vp = `Assets/GameData/Video/Hero/Jp/${hid}_${idx}.mp4`;
      if (videos[vp]) motions.push({
        file: `motion-${id}-video-${idx}`, kind: 'video',
        label: idx === 1 ? '动态演出 I' : '动态演出 II',
        video: vp, poster: portraits[0].file, animations: [], downloaded: true,
      });
    }

    // Voices: N1 greeting + story lines spoken by this heroine
    const voices: AnyMap[] = [];
    const voiceKeysSeen = new Set<string>();
    const pushVoice = (vKey: string, label: string, group: string) => {
      if (!vKey || voiceKeysSeen.has(vKey) || !audios[vKey]) return;
      voiceKeysSeen.add(vKey);
      voices.push({ file: audios[vKey].f, audioKey: vKey, label, group, downloaded: true });
    };
    if (h.VoiceID) pushVoice(`${h.VoiceID}_N1`, `${name} · 角色语音 N1`, '角色语音');
    pushVoice(`${iconStr}_N1`, `${name} · 角色语音 N1`, '角色语音');
    const myStoryIds: string[] = [];
    for (const s of storiesOut) {
      for (const r of s.data.dialogList) {
        const d = dialogById.get(Number(r.id));
        if (!d) continue;
        const a1 = Number(d.NPCID), a2 = Number(d.SNPCID);
        const myAv = a1 > 0 ? avatars.get(a1) : (a2 > 0 ? avatars.get(a2) : null);
        if (myAv && String(myAv.Icon) === iconStr && r.voice) {
          pushVoice(r.voice, String(r.text || r.voice).slice(0, 22), '剧情语音');
        }
      }
      const set = storyIcons.get(s.meta.id);
      if ((set && set.has(iconStr)) || factionChiefIconByStoryId.get(s.meta.id) === iconStr) {
        myStoryIds.push(s.meta.id);
      }
    }

    characters.push({
      id, heroId: hid, avatarId: Number(h.AvatarID),
      name, icon: iconPath, rarityId: `q${Number(h.Quality) || 1}`, rarityLabel: `★${Number(h.Quality) || 1}`, quality: Number(h.Quality) || 1, collected: true,
      description: cleanText(lang[`SHero${hid}Desc`] || ''),
      portraits, cg, motions, voices,
      storyIds: buildCharacterStories(myStoryIds), stories: buildCharacterStories(myStoryIds),
      hasDynamicCg: motions.length > 0,
      storyAvailable: true, cgAvailable: true, voiceAvailable: true,
    });
  }

  const assetMap = { version: 1, packageVersion, rawVersion, images, audios, videos };
  const catalog = {
    game: 'renkakouki',
    generatedAt: new Date().toISOString(),
    packageVersion,
    characters,
    stories: storiesMeta,
    stats: {
      characters: characters.length,
      heroines: characters.length - 1,
      stories: storiesMeta.length,
      dialogues: storiesMeta.reduce((a, s) => a + s.dialogue, 0),
      images: Object.keys(images).length,
      audios: Object.keys(audios).length,
      videos: Object.keys(videos).length,
    },
  };

  return {
    assetMap,
    catalog,
    stories: storiesOut.map(s => ({ id: s.meta.id, data: s.data })),
    bundles: collectRequiredBundles(assetMap),
  };
}


function collectRequiredBundles(assetMap: AnyMap) {
  const bundles = new Map<string, { hash: string; url: string; size: number; kind: 'image' | 'audio' }>();
  const add = (url: string, hash: string, size: number, kind: 'image' | 'audio') => {
    if (!bundles.has(hash)) bundles.set(hash, { hash, url, size, kind });
  };
  for (const entry of Object.values(assetMap.images || {}) as AnyMap[]) {
    add(entry.u, entry.hash, entry.size, 'image');
  }
  for (const entry of Object.values(assetMap.audios || {}) as AnyMap[]) {
    add(entry.u, entry.hash, entry.size, 'audio');
  }
  const videos: Array<{ hash: string; url: string; size: number; file: string }> = [];
  for (const entry of Object.values(assetMap.videos || {}) as AnyMap[]) {
    videos.push({ hash: entry.hash, url: entry.u, size: entry.size, file: entry.f });
  }
  return { bundles: [...bundles.values()], videos, cdnBase: CDN_BASE };
}
