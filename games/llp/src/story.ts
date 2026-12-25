import fs from 'node:fs';
import path from 'node:path';
import type { AdvMap } from './manifest.ts';

type Row = Record<string, unknown>;

export interface Step {
  k: 'bg' | 'bgm' | 'actor' | 'out' | 'say' | 'fx';
  v?: string;
  slot?: number;
  u?: string;
  pos?: string;
  speaker?: string;
  text?: string;
  voice?: string;
}

export interface StoryDoc {
  version: number;
  game: string;
  id: string;
  name: string;
  title: string;
  scriptName: string;
  category: string;
  categoryLabel: string;
  adult: boolean;
  character: string;
  characters: string[];
  videos: string[];
  steps: Step[];
}

export interface Tables {
  sys_ship: Row[];
  sys_avatar: Row[];
  sys_dialog: Row[];
  sys_dialog_group: Row[];
  sys_fate_cg: Row[];
  sys_guide?: Row[];
  sys_guide_story?: Row[];
  sys_slg_tunnel?: Row[];
  sys_npcbuild_tips?: Row[];
}

const tryJsonObj = (v: unknown): Row => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Row;
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Row;
    } catch { /* ignore */ }
  }
  return {};
};

const tryJsonIds = (v: unknown): number[] => {
  let arr: unknown = v;
  if (typeof v === 'string') {
    try { arr = JSON.parse(v); } catch { return []; }
  }
  return Array.isArray(arr) ? arr.map(Number).filter(n => Number.isFinite(n)) : [];
};

export function cleanText(text: string): string {
  return String(text || '')
    .replace(/\\n/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function storyIdForGroup(groupId: number | string): string {
  return `st-${String(groupId).toLowerCase()}`;
}

const listOfGroup = (g: Row): number[] => {
  return tryJsonIds(g.List);
};

/** Populate NPCID -> standee lookup on advMap from sys_avatar and indexed bundles. */
export function buildActorLookup(tables: Tables, advMap: AdvMap): AdvMap {
  const actors: NonNullable<AdvMap['actors']> = {};
  const actorStatic: NonNullable<AdvMap['actorStatic']> = {};
  for (const a of tables.sys_avatar || []) {
    const id = String(a.AvatarID);
    const roleId = String(a.RoleAvatarID || '');
    const shipAv = String(a.ShipAvatarID || '');
    if (Number(a.Spine) === 2 && Number(a.ShipAvatarID) > 0 && advMap.shipVideo[shipAv]) {
      actors[id] = { kind: 'video', id: shipAv };
    } else if (roleId && advMap.fightBig[roleId]) {
      actors[id] = { kind: 'image', id: roleId };
    }
    let staticId = '';
    if (roleId && advMap.fightBig[roleId]) staticId = roleId;
    else if (advMap.fightBig[String(a.ShipID)]) staticId = String(a.ShipID);
    if (staticId) actorStatic[id] = staticId;
  }
  advMap.actors = actors;
  advMap.actorStatic = actorStatic;
  return advMap;
}

const hasActor = (advMap: AdvMap, npcid: string) =>
  Boolean(advMap.actors?.[npcid] || advMap.actorStatic?.[npcid]);

const existingRel = (root: string, rel: string) => {
  if (!root) return '';
  return fs.existsSync(path.join(root, 'library', rel)) ? rel : '';
};

interface RefInfo {
  kind: string;
  cat: string;
  catLabel: string;
  title?: string;
  bgm: string;
  video?: string;
}

/** Pure compiler: tables + lan_Jp dictionary + AdvMap -> 66 ship characters + compiled stories. */
export function compileLlpData(tables: Tables, lan: Record<string, string>, advMap: AdvMap, root = '') {
  buildActorLookup(tables, advMap);

  const dialogById = new Map<number, Row>();
  for (const d of tables.sys_dialog || []) dialogById.set(Number(d.DialogID), d);
  const shipByAvatar = new Map<string, Row>();
  const shipById = new Map<string, Row>();
  for (const s of tables.sys_ship || []) {
    shipById.set(String(s.ShipID), s);
    shipByAvatar.set(String(s.AvatarID), s);
  }

  const fateGroupToShip = new Map<number, string>();
  for (const r of tables.sys_fate_cg || []) {
    if (r.Type !== 'Dialog') continue;
    const tp = tryJsonObj(r.TypeP);
    const id = Number(tp?.ID ?? r.DialogGroupID);
    if (Number.isFinite(id) && id > 0) fateGroupToShip.set(id, String(r.ShipID));
  }

  const refByGroup = new Map<number, RefInfo[]>();
  const pushRef = (gid: number, ref: RefInfo) => {
    if (!gid) return;
    if (!refByGroup.has(gid)) refByGroup.set(gid, []);
    refByGroup.get(gid)!.push(ref);
  };
  for (const r of tables.sys_guide_story || []) {
    const gid = Number(r.DialogGroupID);
    const p = tryJsonObj(r.Params);
    const video = p?.VideoName && advMap.videos[String(p.VideoName).toLowerCase()] ? String(p.VideoName) : undefined;
    pushRef(gid, { kind: 'storyGuide', cat: 'storyGuide', catLabel: '世界观剧情', title: `世界观剧情 #${r.ID}`, bgm: 'FortBGM', video });
  }
  for (const r of tables.sys_guide || []) {
    pushRef(Number(r.DialogGroupID), { kind: 'guide', cat: 'guide', catLabel: '引导对话', bgm: 'FortBGM' });
  }
  for (const r of tables.sys_slg_tunnel || []) {
    if (Number(r.FirstDialog) > 0) pushRef(Number(r.FirstDialog), { kind: 'tunnel', cat: 'tunnel', catLabel: '探索对话', title: `隧道探索 #${r.TunnelID}（入口）`, bgm: 'TunnelBGM' });
    if (Number(r.EndDialog) > 0) pushRef(Number(r.EndDialog), { kind: 'tunnel', cat: 'tunnel', catLabel: '探索对话', title: `隧道探索 #${r.TunnelID}（终点）`, bgm: 'TunnelBGM' });
  }
  for (const r of tables.sys_npcbuild_tips || []) {
    pushRef(Number(r.DialogGroupID), { kind: 'base', cat: 'base', catLabel: '基地对话', bgm: 'FortBGM' });
  }

  let defaultBg = Object.keys(advMap.bgMap)[0] || 'FateBg';
  if (advMap.bgMap.common) defaultBg = 'Common';
  if (advMap.bgMap.fatebg) defaultBg = 'FateBg';
  const commonBg = defaultBg;

  const stories: any[] = [];
  const storyDocs: Record<string, StoryDoc> = {};
  const charStoryIds = new Map<string, string[]>();

  const recordCharStory = (cid: string, sid: string) => {
    if (!charStoryIds.has(cid)) charStoryIds.set(cid, []);
    const arr = charStoryIds.get(cid)!;
    if (!arr.includes(sid)) arr.push(sid);
  };

  for (const g of tables.sys_dialog_group || []) {
    const gid = Number(g.DialogGroupID);
    const ids = listOfGroup(g);
    const sayLines: Array<{ row: Row; text: string; npcid: string; speaker: string; voice: string }> = [];
    for (const id of ids) {
      const row = dialogById.get(id);
      if (!row) continue;
      const localized = lan[`S_Dialog_${id}_Content`];
      if (!localized || !String(localized).trim()) continue;
      const text = cleanText(localized);
      if (!text) continue;
      const npcid = String(row.NPCID ?? '');
      const avatarName = String(lan[`S_Avatar_${npcid}_Name`] || '').trim();
      const speaker = avatarName && npcid !== '1001' && Number(row.Type) !== 1 ? avatarName : '';
      const aud = row.Audio == null ? '0' : String(row.Audio).trim();
      const voice = /^[1-9]\d*$/.test(aud) ? `d:${aud}` : '';
      sayLines.push({ row, text, npcid, speaker, voice });
    }
    if (!sayLines.length) continue;

    const speakerVotes = new Map<string, number>();
    const appearingShips = new Set<string>();
    for (const l of sayLines) {
      const ship = shipByAvatar.get(l.npcid);
      if (ship && l.speaker) {
        const cid = `ch${ship.ShipID}`;
        speakerVotes.set(cid, (speakerVotes.get(cid) || 0) + 1);
        appearingShips.add(cid);
      }
    }

    let category = 'other';
    let categoryLabel = '剧情片段';
    let title = '';
    let bg = commonBg;
    let bgm = 'FortBGM';
    let primaryChar = 'main';
    const cutscenes: string[] = [];

    const fateShip = fateGroupToShip.get(gid);
    if (fateShip && shipById.has(fateShip)) {
      category = 'fate';
      categoryLabel = '角色羁绊';
      primaryChar = `ch${fateShip}`;
      const shipName = lan[`S_Ship_${fateShip}_Name`] || `シップ${fateShip}`;
      title = `${shipName} · 羁绊剧情`;
      bg = defaultBg;
      bgm = 'FortBGM';
    } else {
      const refs = refByGroup.get(gid) || [];
      const preferred = refs.find(r => r.kind === 'storyGuide') || refs.find(r => r.kind === 'tunnel') || refs[0];
      if (preferred) {
        category = preferred.cat;
        categoryLabel = preferred.catLabel;
        bgm = preferred.bgm;
        if (preferred.title) title = preferred.title;
      }
      for (const r of refs) if (r.video && !cutscenes.includes(r.video)) cutscenes.push(r.video);

      const topSpeaker = [...speakerVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      primaryChar = topSpeaker || 'main';
      if (!title) {
        const preview = sayLines[0].text.replace(/\s+/g, ' ').slice(0, 16);
        const sp = [...speakerVotes.keys()].slice(0, 1).map(cid => shipById.get(cid.slice(2)) ? lan[`S_Ship_${cid.slice(2)}_Name`] : '').filter(Boolean)[0];
        title = sp ? `${sp}：${preview}${sayLines[0].text.length > 16 ? '…' : ''}` : `剧情片段 ${gid}：${preview}…`;
      }
    }

    const charIds = primaryChar === 'main'
      ? [...appearingShips]
      : Array.from(new Set([primaryChar, ...appearingShips]));

    const steps: Step[] = [{ k: 'bg', v: bg }, { k: 'bgm', v: bgm }];
    const sideActor: Array<string | null> = [null, null];
    for (const l of sayLines) {
      if (l.speaker && hasActor(advMap, l.npcid)) {
        const slot = Number(l.row.Pos) === 0 ? 0 : 1;
        if (sideActor[slot] !== l.npcid) {
          steps.push({ k: 'actor', slot, u: l.npcid, pos: slot === 0 ? 'LEFT' : 'RIGHT' });
          sideActor[slot] = l.npcid;
        }
      }
      steps.push({ k: 'say', speaker: l.speaker, text: l.text, voice: l.voice });
    }

    const id = storyIdForGroup(gid);
    const voiceTotal = sayLines.filter(s => s.voice).length;
    const entry = {
      id,
      title,
      scriptName: `sys_dialog_group:${gid}`,
      file: `stories/${id}.json`,
      script: `stories/${id}.json`,
      scriptFormat: 'json',
      scriptFormatLabel: '编译剧情 JSON',
      builtIn: true,
      category,
      categoryLabel,
      character: primaryChar,
      characters: charIds,
      adult: false,
      tags: [categoryLabel, ...(voiceTotal ? [`语音 ${voiceTotal}`] : []), ...(cutscenes.length ? ['含过场动画'] : [])],
      dialogue: sayLines.length,
      voiceTotal,
      voiceSaved: voiceTotal,
      groupId: gid,
      downloaded: true,
      complete: true,
    };
    stories.push(entry);
    storyDocs[id] = {
      version: 1,
      game: 'llp',
      id,
      name: title,
      title,
      scriptName: entry.scriptName,
      category,
      categoryLabel,
      adult: false,
      character: primaryChar,
      characters: charIds,
      videos: cutscenes,
      steps,
    };

    for (const cid of charIds) recordCharStory(cid, id);
    if (primaryChar === 'main') recordCharStory('main', id);
  }

  stories.sort((a, b) => {
    if (a.category === 'fate' && b.category !== 'fate') return -1;
    if (b.category === 'fate' && a.category !== 'fate') return 1;
    return Number(a.groupId) - Number(b.groupId);
  });

  const buildShipVoices = (s: Row): Array<{ tag: string; label: string; group: string; file: string }> => {
    const out: Array<{ tag: string; label: string; group: string; file: string }> = [];
    const seen = new Set<string>();
    const add = (rawId: unknown, label: string) => {
      const id = String(rawId);
      if (!id || id === '0' || seen.has(id)) return;
      if (!advMap.audioBanks.ship_jp?.[id.toLowerCase()]) return;
      seen.add(id);
      out.push({
        tag: `s:${id}`,
        label: `${label} ${id}`,
        group: label,
        file: existingRel(root, `media/voice/s_${id}.m4a`),
      });
    };
    const au = tryJsonObj(s.Audio);
    const groupLabels: Record<string, string> = { dispatch: '派遣', march: '行军', show: '展示', battle: '战斗' };
    if (au && typeof au === 'object') {
      for (const [key, vals] of Object.entries(au)) {
        if (Array.isArray(vals)) for (const v of vals) add(v, groupLabels[key] || key);
      }
    }
    for (const r of tables.sys_fate_cg || []) {
      if (r.Type !== 'Audio' || String(r.ShipID) !== String(s.ShipID)) continue;
      const tp = tryJsonObj(r.TypeP);
      if (tp?.ID != null) add(tp.ID, '羁绊');
    }
    return out;
  };

  const avByAvatarId = new Map<string, Row>();
  for (const a of tables.sys_avatar || []) avByAvatarId.set(String(a.AvatarID), a);

  const characters = (tables.sys_ship || []).map((s: Row) => {
    const sid = String(s.ShipID);
    const av = avByAvatarId.get(String(s.AvatarID)) || {};
    const videoId = String(av.ShipAvatarID || s.ShipID);
    const roleId = String(av.RoleAvatarID || s.AvatarID || s.ShipID);
    const name = String(lan[`S_Ship_${sid}_Name`] || `シップ${sid}`);
    const desc = cleanText(lan[`S_Ship_${sid}_Desc`] || '');
    const score = String(s.ScoreName || '');

    const portraits: any[] = [];
    if (advMap.shipVideo[videoId]) {
      const base = `media/portrait/shipvideo_${videoId}`;
      portraits.push({
        phase: 'anim', label: '动态立绘', kind: 'actor', u: `v:${videoId}`,
        file: existingRel(root, `${base}.png`), video: existingRel(root, `${base}.webm`),
      });
    }
    if (advMap.fightBig[roleId]) {
      portraits.push({
        phase: 'static', label: '立绘（静态）', kind: 'actor', u: `f:${roleId}`,
        file: existingRel(root, `media/portrait/fight_${roleId}.png`), video: '',
      });
    }

    const cg: any[] = [];
    if (advMap.shipMeet[sid]) {
      cg.push({
        label: 'シップミート CG', kind: 'cg', u: `meet:${sid}`,
        file: existingRel(root, `media/cg/meet_${sid}.png`),
      });
    }

    const voices = buildShipVoices(s);
    const storyIds = charStoryIds.get(`ch${sid}`) || [];
    return {
      id: `ch${sid}`,
      name,
      rarityLabel: score,
      cv: '',
      artists: [] as string[],
      bio: desc || `${score ? `${score} · ` : ''}ラスト・ロストパラダイス キャラクター（シップID ${sid}）`,
      iconKey: sid,
      iconUni: sid,
      icon: existingRel(root, `media/icon/icon_${sid}.png`),
      storyAvailable: storyIds.length > 0,
      stories: storyIds,
      storyCount: storyIds.length,
      collected: false,
      voiceAvailable: voices.length > 0,
      cgAvailable: cg.length > 0,
      portraits,
      cg,
      voices,
      sortId: Number(s.ShipID),
    };
  });
  characters.sort((a, b) => a.sortId - b.sortId);

  const rescueCg: any[] = [];
  for (const s of tables.sys_ship || []) {
    const sid = String(s.ShipID);
    if (!advMap.shipMeet[sid]) continue;
    rescueCg.push({
      label: `${lan[`S_Ship_${sid}_Name`] || sid} · シップミート`,
      kind: 'cg',
      u: `meet:${sid}`,
      file: existingRel(root, `media/cg/meet_${sid}.png`),
    });
  }
  for (const key of Object.keys(advMap.rescue).sort()) {
    rescueCg.push({
      label: key.replace(/^bg_/, '避难所事件 ').replace(/_open$/i, ' · 解锁图').replace(/^open_/i, '解锁插画 ').replace(/_/g, ' '),
      kind: 'cg',
      u: `rescue:${key}`,
      file: existingRel(root, `media/cg/rescue_${key}.png`),
    });
  }

  const mainChar = {
    id: 'main',
    name: '剧情与 CG 总览',
    rarityLabel: '',
    cv: '',
    artists: [] as string[],
    bio: `收录全游戏 ${stories.length} 篇含日文的编译剧本（${stories.filter(s => s.category === 'fate').length} 篇角色羁绊剧情 + 引导/探索/基地等剧情）及 ${rescueCg.length} 张シップミート CG / 避难所解锁插画。`,
    iconKey: '',
    icon: '',
    storyAvailable: true,
    stories: stories.map(s => s.id),
    storyCount: stories.length,
    collected: false,
    voiceAvailable: false,
    cgAvailable: rescueCg.length > 0,
    portraits: [] as any[],
    cg: rescueCg,
    voices: [] as any[],
  };

  const indexCharacters = [mainChar, ...characters.map(({ sortId: _sortId, ...rest }) => rest)];
  const index = {
    game: 'llp',
    characters: indexCharacters,
    images: [],
    audio: [],
    skeletons: [],
    stories,
    stats: {
      characters: characters.length,
      stories: stories.length,
      dialogues: stories.reduce((n, s) => n + (s.dialogue || 0), 0),
      voices: stories.reduce((n, s) => n + (s.voiceTotal || 0), 0),
      cg: indexCharacters.reduce((n, c) => n + c.cg.length, 0),
    },
  };
  const catalog = {
    version: 1,
    game: 'llp',
    builtAt: new Date().toISOString(),
    stats: index.stats,
    characters: indexCharacters.map(c => ({ id: c.id, name: c.name, bio: c.bio })),
    stories,
  };
  return { index, catalog, storyDocs };
}
