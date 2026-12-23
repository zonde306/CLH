import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { AssetRef, readJson } from './source.ts';

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'];
const STORY_PREFIX = 'Assets/Scone/Bundle/Adventure/';

export function canonicalId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^(main|event|audio)$/.test(value) || /^[0-9]{4}$/.test(value) ? value : null;
}

export function collectionScope(scope: unknown = 'all') {
  if (!VALID_SCOPES.includes(scope as string)) throw new Error('maokarinx 支持立绘、CG、动态 CG、语音或剧情下载。');
  return scope as string;
}

export function catalogFile(root: string) { return path.join(root, 'metadata/catalog.json'); }

export function readCatalog(root: string): any {
  const file = catalogFile(root);
  if (!fs.existsSync(file)) throw new Error('魔王カリンちゃんＲＰＧ 角色目录尚未初始化。');
  const catalog = readJson(file, null);
  if (!catalog || !Array.isArray(catalog.characters)) throw new Error('魔王カリンちゃんＲＰＧ 角色目录无效。');
  return catalog;
}

export function tryReadCatalog(root: string): any {
  try { return readCatalog(root); } catch { return null; }
}

export function writeCatalog(root: string, catalog: any) {
  const file = catalogFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(catalog));
}

export function scopeForRole(role: any, scope: string) {
  if (role.id === 'audio') {
    if (scope === 'all' || scope === 'voices') return 'voices';
    throw new Error('音频角色仅支持语音/音乐下载。');
  }
  if (role.kind === 'story') {
    if (scope === 'all' || scope === 'stories') return 'stories';
    if (scope === 'cg') return 'cg';
    if (scope === 'motions') {
      if (!role.hasDynamicCg) throw new Error('该角色暂无可用动态 CG。');
      return 'motions';
    }
    if (scope === 'voices') return 'voices';
    throw new Error('剧情角色不支持立绘下载。');
  }
  if (scope === 'stories' && !(role.stories || []).length) throw new Error('该角色暂无可用剧情。');
  if (scope === 'cg' && !(role.cgs || []).length) throw new Error('该角色暂无可用 CG。');
  if (scope === 'motions' && !role.hasDynamicCg) throw new Error('该角色暂无可用动态 CG。');
  if (scope === 'voices' && !(role.voices || []).length) throw new Error('该角色暂无可用语音。');
  return scope;
}

function parseCsv(text: string): Record<string, string>[] {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); field = ''; rows.push(row); row = []; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0].map(item => item.trim());
  return rows.slice(1).filter(values => values.some(value => value.trim())).map(values => {
    const record: Record<string, string> = {};
    for (let i = 0; i < header.length; i += 1) record[header[i]] = (values[i] || '').trim();
    return record;
  });
}

function masterCsv(files: Record<string, string>, name: string): Record<string, string>[] {
  const entry = Object.entries(files).find(([file]) => file === name || file === name.replace(/\.csv$/, '') || file.endsWith('/' + name));
  return entry ? parseCsv(entry[1]) : [];
}

function categoryInfo(top: string) {
  if (top === '01_main') return { key: 'main', label: '主线剧情' };
  if (top === '02_event') return { key: 'event', label: '活动剧情' };
  if (top === '03_chara') return { key: 'chara', label: '角色剧情' };
  if (top === '04_interaction') return { key: 'interaction', label: '互动剧情' };
  if (top === '05_tsuioku') return { key: 'tsuioku', label: '追忆剧情' };
  if (top === '06_promotion') return { key: 'promotion', label: '宣传剧情' };
  return { key: 'extra', label: '其他剧情' };
}

function shortSlug(filename: string) {
  const match = /^[0-9]+_([a-z0-9]+)/i.exec(filename || '');
  return match ? match[1].toLowerCase() : '';
}

function buildCatalog(version: string, keys: Map<string, AssetRef>, master: Record<string, string>) {
  const buildDate = new Date().toISOString();
  const characters: any[] = [];
  const characterRows = masterCsv(master, 'm_character_graphics.csv');
  const bgRows = masterCsv(master, 'm_bg_graphics.csv');
  const charByAdv = new Map<string, any>();

  const ref = (key: string) => {
    const found = keys.get(key);
    return found ? { key: found.key, bundle: found.bundle } : null;
  };

  for (const row of characterRows) {
    const id = row.id;
    if (!/^[0-9]{4}$/.test(id)) continue;
    const slug = shortSlug(row.fullbody_filename || row.icon_filename || row.adv_filename);
    const role: any = {
      id,
      name: row.name || id,
      nameAliases: [id, row.name, row.adv_id, row.voice_id, slug].filter(Boolean),
      kind: 'character',
      slug,
      voiceId: row.voice_id || id,
      advId: row.adv_id || '',
      assets: {
        icon: ref(`Assets/Scone/Bundle/Character/Icon/${row.icon_filename}.png`),
        illust: ref(`Assets/Scone/Bundle/Character/Illust/${row.icon_filename}.png`),
        cutin: ref(`Assets/Scone/Bundle/Character/Cutin/Body/${row.cutin_filename}.png`),
        battleIcon: ref(`Assets/Scone/Bundle/Character/BattleIcon/${row.battle_icon_filename}.png`),
        body: ref(`Assets/Scone/Bundle/Character/Adventure/${row.adv_filename}.prefab`)
      },
      voices: [],
      stories: [],
      cgs: []
    };
    if (row.voice_id) charByAdv.set(row.voice_id, role);
    if (row.adv_id) charByAdv.set(row.adv_id, role);
    characters.push(role);
  }
  const roleById = new Map(characters.map(role => [role.id, role]));

  // Voice directories map to characters by voice id prefix or romanized name.
  const slugRoles = new Map<string, any>();
  for (const role of characters) if (role.slug && !slugRoles.has(role.slug)) slugRoles.set(role.slug, role);
  const voiceDirs = new Map<string, AssetRef[]>();
  for (const key of keys.keys()) {
    if (!key.startsWith('Assets/Scone/Bundle/Sound/Voice/') || !/\.(ogg|wav|m4a|mp3)$/i.test(key)) continue;
    const dir = key.slice('Assets/Scone/Bundle/Sound/Voice/'.length).split('/')[0];
    if (!dir) continue;
    const list = voiceDirs.get(dir) || [];
    list.push(keys.get(key)!);
    voiceDirs.set(dir, list);
  }
  const allVoiceDirs: any[] = [];
  for (const [dir, refs] of voiceDirs) {
    let role = roleById.get(dir.split('_')[0]);
    if (!role) {
      const tokens = dir.replace(/^[0-9]+_?/, '').toLowerCase().split('_');
      for (const token of tokens) {
        if (slugRoles.has(token)) { role = slugRoles.get(token); break; }
      }
    }
    if (!role) continue;
    const sorted = refs.slice().sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
    role.voices.push({ dir, keys: sorted });
    allVoiceDirs.push({ dir, role: role.id, count: sorted.length });
  }

  // Stories
  const stories: any[] = [];
  const storyByRole = new Map<string, any[]>();
  for (const key of keys.keys()) {
    if (!key.startsWith(STORY_PREFIX) || !key.endsWith('/script.txt')) continue;
    const rel = key.slice(STORY_PREFIX.length, -'/script.txt'.length);
    const parts = rel.split('/');
    const top = parts[0];
    const info = categoryInfo(top);
    let roleId = info.key === 'main' ? 'main' : 'event';
    let characterId: string | null = null;
    if (top === '03_chara' && parts[1]) {
      const dir = parts[1];
      const role = charByAdv.get(dir.split('_')[0]) || roleById.get(dir.split('_')[0]);
      if (role) { roleId = role.id; characterId = role.id; }
    }
    const storyId = rel.replace(/[^0-9A-Za-z_.-]+/g, '__');
    const story = {
      id: storyId,
      path: rel,
      key,
      bundle: keys.get(key)!.bundle,
      prefix: `${STORY_PREFIX}${rel}/`,
      role: roleId,
      characters: characterId ? [characterId] : ['event'],
      category: info.key,
      categoryLabel: info.label,
      title: rel,
      chapter: '',
      order: rel,
      voiceBundles: {},
      cgBundles: {},
      animeBundles: {},
      hasDynamicCg: false
    };
    stories.push(story);
    const list = storyByRole.get(roleId) || [];
    list.push(story);
    storyByRole.set(roleId, list);
    if (characterId) roleById.get(characterId)?.stories.push(story.id);
  }
  const storyByPrefix = new Map(stories.map(story => [story.prefix, story]));
  for (const [key, value] of keys) {
    if (!key.startsWith(STORY_PREFIX)) continue;
    const voiceAt = key.indexOf('/voice/wav/');
    if (voiceAt >= 0 && /\.(ogg|wav|m4a)$/i.test(key)) {
      const story = storyByPrefix.get(key.slice(0, voiceAt) + '/');
      if (story) {
        const name = key.slice(voiceAt + '/voice/wav/'.length).replace(/\.[^.]+$/, '');
        story.voiceBundles[name] = value.bundle;
      }
    }
    const cgAt = key.indexOf('/cg/');
    if (cgAt >= 0 && /\.(png|jpg|jpeg|webp)$/i.test(key)) {
      const story = storyByPrefix.get(key.slice(0, cgAt) + '/');
      if (story) story.cgBundles[key.slice(cgAt + 1)] = value.bundle;
    }
    const animeAt = key.indexOf('/anime/');
    if (animeAt >= 0) {
      const story = storyByPrefix.get(key.slice(0, animeAt) + '/');
      if (story) {
        const name = key.slice(animeAt + '/anime/'.length).split('/')[0];
        if (name) story.animeBundles[name] = value.bundle;
      }
    }
  }
  for (const story of stories) story.hasDynamicCg = Object.keys(story.animeBundles).length > 0;
  const storyMap = new Map(stories.map(story => [story.id, story]));
  for (const role of characters) role.stories = role.stories.filter((id: string) => storyMap.has(id));

  // CGs
  const cgs: any[] = [];
  const cgByRole = new Map<string, any[]>();
  for (const key of keys.keys()) {
    if (!key.startsWith(STORY_PREFIX) || !/\/cg\/[^/]+\.(png|jpg|jpeg|webp)$/i.test(key)) continue;
    const rel = key.slice(STORY_PREFIX.length);
    const parts = rel.split('/');
    let characterId: string | null = null;
    if (parts[0] === '03_chara' && parts[1]) {
      const role = charByAdv.get(parts[1].split('_')[0]) || roleById.get(parts[1].split('_')[0]);
      if (role) characterId = role.id;
    }
    const cg = {
      id: rel,
      key,
      bundle: keys.get(key)!.bundle,
      label: parts[parts.length - 1],
      character: characterId,
      storyPrefix: `${STORY_PREFIX}${rel.split('/').slice(0, -2).join('/')}/`
    };
    cgs.push(cg);
    if (characterId) {
      const list = cgByRole.get(characterId) || [];
      list.push({ id: cg.id, key: cg.key, bundle: cg.bundle, label: cg.label });
      cgByRole.set(characterId, list);
    }
  }
  for (const [id, list] of cgByRole) roleById.get(id)?.cgs.push(...list);

  // Backgrounds
  const backgrounds: Record<string, { id: string; filename: string; key: string; bundle: string }> = {};
  for (const row of bgRows) {
    const filename = row.filename;
    const asset = ref(`Assets/Scone/Bundle/Sprite/Bg/${filename}.png`);
    if (!asset) continue;
    backgrounds[row.id] = { id: row.id, filename, key: asset.key, bundle: asset.bundle };
  }

  // BGM / SE
  const bgm: any[] = [];
  const se: any[] = [];
  for (const key of keys.keys()) {
    const asset = keys.get(key)!;
    if (key.startsWith('Assets/Scone/Bundle/Sound/BGM/') && /\.(ogg|wav|m4a|mp3)$/i.test(key)) {
      const label = key.split('/').pop()!.replace(/\.[^.]+$/, '');
      bgm.push({ id: `bgm:${label}`, key, bundle: asset.bundle, label, group: 'BGM' });
    } else if (key.startsWith('Assets/Scone/Bundle/Sound/SE/') && /\.(ogg|wav|m4a|mp3)$/i.test(key)) {
      const label = key.split('/').pop()!.replace(/\.[^.]+$/, '');
      se.push({ id: `se:${label}`, key, bundle: asset.bundle, label, group: 'SE' });
    }
  }
  bgm.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
  se.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));

  const mainStories = stories.filter(story => story.category === 'main').sort((a, b) => a.order.localeCompare(b.order));
  const eventStories = stories.filter(story => story.role === 'event').sort((a, b) => a.order.localeCompare(b.order));
  const synthetic = (id: string, name: string, kind: string, storyList: any[]) => ({
    id, name, nameAliases: [id, name], kind,
    assets: { icon: null, illust: null, cutin: null, battleIcon: null, body: null },
    voices: [], stories: storyList.map(story => story.id), cgs: []
  });
  const main = synthetic('main', '主线剧情', 'story', mainStories);
  const event = synthetic('event', '活动 / 互动剧情', 'story', eventStories);
  const audio: any = synthetic('audio', '音乐 / 音效', 'audio', []);
  audio.voices = [
    { dir: 'BGM', keys: bgm.map(item => ({ key: item.key, bundle: item.bundle, label: item.label })) },
    { dir: 'SE', keys: se.map(item => ({ key: item.key, bundle: item.bundle, label: item.label })) }
  ];

  const allCharacters = [...characters, main, event, audio];
  for (const role of allCharacters) {
    role.hasDynamicCg = role.id !== 'audio' && stories.some(story => story.hasDynamicCg && (story.role === role.id || (story.characters || []).includes(role.id)));
  }
  const catalog = {
    version,
    generated: buildDate,
    source: 'public Addressables catalog',
    characters: allCharacters,
    stories,
    cgs,
    backgrounds,
    bgm,
    se,
    stats: {
      characters: characters.length,
      stories: stories.length,
      cgs: cgs.length,
      backgrounds: Object.keys(backgrounds).length,
      bgm: bgm.length,
      se: se.length,
      voiceDirs: allVoiceDirs.length,
      dynamicCg: stories.filter(story => story.hasDynamicCg).length
    }
  };
  return catalog;
}

export { buildCatalog };
