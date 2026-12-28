import { storyFileId } from './source.ts';
import { resolveSelectChoices } from './script-utils.ts';

/** 立绘 sprite id → 角色名（已合并 1012→1052、1031→1051 两个版本变体）。 */
export const SPRITE_NAMES: Record<string, string> = {
  '1001': "ナナ",
  '1010': "幕ノ内　桜子",
  '1011': "氷室　静乃",
  '1013': "針塚　つむぎ",
  '1020': "雁部　沙月",
  '1021': "的場　悠美",
  '1022': "柏田　祥子",
  '1023': "新辺　舞香",
  '1030': "鴬谷　小梅",
  '1032': "木屋　留美",
  '1033': "美好　麗",
  '1040': "鳳凰院　桐華",
  '1041': "保科　康恵",
  '1042': "内田　栞",
  '1043': "清水　純花",
  '1050': "八橋　綾芽",
  '1051': "東城　杏奈",
  '1052': "足達　蘭",
  '1061': "観月　琴葉",
  '1062': "高城　巴",
  '1065': "牡丹　あげは",
  '1066': "牡丹　うすは",
  '1070': "藤沢　しのぶ",
  '1071': "竹村　明日香",
  '1072': "ミシェル",
  '1080': "萩山　伊乃",
  '1081': "深森　美姫",
  '1082': "冴木　凛",
  '1090': "鳳凰院　桐夜",
  '1091': "籠中　千登里",
  '1100': "若松　美鶴",
  '1101': "嵯峨　茉莉花",
  '1110': "鹿島　紅葉",
  '1111': "梶村　えみり",
  '1120': "柳沢　雨音",
  '1121': "蜂谷　めい",
  '1122': "忌部　莉紗",
  '1123': "茨目　葵",
  '5000': "レミ",
  '5001': "アミ",
  '5006': "伊藤　舞雪",
  '5007': "七沢　みあ",
  '5008': "七木戸　さより",
  '5009': "賢定　瑛理",
  '5010': "レイン",
  '5011': "水野　美兎",
  '5012': "青井　七海",
  '5013': "長森　三景",
  '5014': "実成　亜衣",
  '5015': "大畝　紗子",
  '5016': "リコ",
  '5017': "ルナ",
  '5018': "サクラ",
  '5019': "セレス",
  '5023': "プリシラ",
  '5024': "ルーチェ",
  '5025': "ウィステリア",
  '8002': "一ノ瀬　るい",
  '8006': "クマ",
  '8015': "井森　萌子",
  '20002': "眞紗良　真白",
  '20004': "御代　胡桃",
  '20057': "八幡　乱舞",
};

export const SPRITE_CANONICAL: Record<string, string> = { '1012': '1052', '1031': '1051' };
export const SPRITE_VARIANTS: Record<string, string[]> = { '1052': ['1052', '1012'], '1051': ['1051', '1031'] };

export const GROUP_CARDS = [
  { id: 'group-main', name: '主线剧情', key: 'group-main' },
  { id: 'group-event', name: '活动剧情', key: 'group-event' },
  { id: 'group-cards', name: '图鉴卡牌（其他角色）', key: 'group-cards' }
];

export const CATEGORY_LABELS: Record<string, string> = {
  album: 'H 回想',
  nampa: '逆ナン剧情',
  quest: '主线剧情',
  event: '活动剧情',
  tutorial: '新手教程'
};

export const CATEGORY_ORDER = ['nampa', 'album', 'quest', 'event', 'tutorial'];

export function canonicalSprite(id: unknown): string {
  const key = String(id ?? '').trim();
  return SPRITE_CANONICAL[key] || key;
}

export function isMainSprite(id: string): boolean {
  return /^1[01]\d\d$/.test(id);
}

function normalizeName(value: unknown): string {
  let text = String(value ?? '');
  text = text.replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, '');
  text = text.replace(/[\s\u3000]+/g, '');
  text = text.replace(/^[☆★♪・\-—~～]+|[☆★♪！!?？・\-—~～]+$/g, '');
  return text.toLowerCase();
}

const EXTRA_ALIASES: [string, string][] = [
  ['牡丹姉妹', '1065'],
  ['牡丹姐妹', '1065']
];

/** 角色名（全名/短名）→ 角色 id 的别名表（按别名长度降序匹配）。 */
const ALIAS_ENTRIES: [string, string][] = (() => {
  const map = new Map<string, string>();
  for (const [id, full] of Object.entries(SPRITE_NAMES)) {
    const normFull = normalizeName(full);
    if (normFull) map.set(normFull, id);
    const parts = String(full).split(/[\s\u3000]+/).filter(Boolean);
    const given = parts.length > 1 ? parts[parts.length - 1] : '';
    const normGiven = normalizeName(given);
    if (normGiven && !map.has(normGiven)) map.set(normGiven, id);
    else if (normGiven && map.get(normGiven) !== id && !isMainSprite(map.get(normGiven)!)) map.set(normGiven, id);
  }
  for (const [alias, id] of EXTRA_ALIASES) map.set(normalizeName(alias), id);
  return [...map.entries()].sort((a, b) => b[0].length - a[0].length);
})();

export function resolveOwnerByName(value: unknown): string | null {
  const text = normalizeName(value);
  if (!text) return null;
  for (const [alias, id] of ALIAS_ENTRIES) {
    if (text === alias) return id;
  }
  for (const [alias, id] of ALIAS_ENTRIES) {
    if (alias.length >= 1 && text.includes(alias)) return id;
  }
  return null;
}

export interface CatalogInput {
  cards?: unknown[];
  cardDetails?: Record<string, unknown>;
  lewd?: unknown[];
  scriptPaths?: string[];
  selectScripts?: Record<string, unknown>;
}

function normalizeScriptId(value: unknown): string {
  return String(value ?? '').trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/^(?:master\/)?story\/p\//, '').replace(/^\/+/, '').replace(/\.json$/i, '').replace(/\\/g, '/');
}

function cardDetailOf(cardDetails: Record<string, unknown>, cardId: string): any {
  const raw = cardDetails[cardId] as any;
  if (!raw || typeof raw !== 'object') return null;
  return raw.card_data || raw;
}

/** 由 API 原始响应 + 已发现剧本路径构建本地目录（角色、分组卡、去重后的剧本索引）。 */
export function buildCatalog(data: CatalogInput) {
  const scriptPaths = (data.scriptPaths || []).map(normalizeScriptId).filter(Boolean);
  const scriptSet = new Set(scriptPaths);
  const cardDetails = data.cardDetails || {};
  const selectScripts = data.selectScripts || {};

  const characters: any[] = [];
  const charMap = new Map<string, any>();
  for (const [id, name] of Object.entries(SPRITE_NAMES)) {
    const item: any = {
      id,
      key: id,
      name,
      kind: 'chara',
      main: isMainSprite(id),
      sprites: SPRITE_VARIANTS[id] || [id],
      cards: [],
      storyIds: [],
      collected: false
    };
    charMap.set(id, item);
    characters.push(item);
  }
  for (const card of GROUP_CARDS) {
    const item: any = { id: card.id, key: card.key, name: card.name, kind: 'group', cards: [], storyIds: [], collected: false };
    charMap.set(card.id, item);
    characters.push(item);
  }

  // 卡牌归属
  for (const rawCard of data.cards || []) {
    const card = rawCard as any;
    if (!card || card.card_id == null) continue;
    const cardId = String(card.card_id);
    const detail = cardDetailOf(cardDetails, cardId);
    const name = String(detail?.name || card.name || '').trim();
    const rarity = String(detail?.rarity?.rarity_name || card.rarity?.rarity_name || '').trim();
    if (!name) continue;
    const ownerId = resolveOwnerByName(name) || 'group-cards';
    const owner = charMap.get(ownerId) || charMap.get('group-cards');
    if (!owner) continue;
    owner.cards.push({ cardId, name, rarity, hasVoice: Boolean(detail?.voice) });
  }
  for (const chara of characters) {
    if (Array.isArray(chara.cards) && chara.cards.length > 1) {
      chara.cards.sort((a: any, b: any) => Number(a.cardId) - Number(b.cardId));
    }
  }

  const stories: any[] = [];
  const byScript = new Map<string, any>();
  const titleCountByOwner = new Map<string, Map<string, number>>();

  const uniqueTitle = (owner: string, baseTitle: string) => {
    if (!titleCountByOwner.has(owner)) titleCountByOwner.set(owner, new Map());
    const map = titleCountByOwner.get(owner)!;
    const next = (map.get(baseTitle) || 0) + 1;
    map.set(baseTitle, next);
    return next === 1 ? baseTitle : `${baseTitle}（${next}）`;
  };

  const pushOwnerStory = (ownerId: string, storyId: string) => {
    const chara = charMap.get(ownerId);
    if (chara && !chara.storyIds.includes(storyId)) chara.storyIds.push(storyId);
  };

  const addStory = (entry: {
    scriptId: string; owner: string; linked?: string[]; category: string; title: string; label?: string;
    groupLabel?: string; adult?: boolean; scripts?: string[]; select?: any; heroineId?: string;
    lewdSceneId?: number | null; lewdImage?: string;
  }) => {
    const scriptId = normalizeScriptId(entry.scriptId);
    if (!scriptId || byScript.has(scriptId)) return byScript.get(scriptId);
    const id = storyFileId(scriptId);
    const categoryLabel = CATEGORY_LABELS[entry.category] || '剧情';
    const owner = charMap.has(entry.owner) ? entry.owner : 'group-event';
    const scripts = [...new Set((entry.scripts || [scriptId]).map(normalizeScriptId).filter(s => s && scriptSet.has(s)))];
    if (!scripts.includes(scriptId)) scripts.unshift(scriptId);
    const item: any = {
      id,
      scriptId,
      file: `stories/${id}.json`,
      scripts,
      title: uniqueTitle(owner, entry.title),
      character: owner,
      characters: [...new Set([owner, ...(entry.linked || [])].filter(id => charMap.has(id)))],
      category: entry.category,
      categoryLabel,
      kindLabel: categoryLabel,
      label: entry.label || '',
      groupLabel: entry.groupLabel || '',
      adult: Boolean(entry.adult),
      tags: entry.adult ? ['含成人内容'] : []
    };
    if (entry.select) item.select = entry.select;
    if (entry.heroineId) item.heroineId = entry.heroineId;
    if (entry.lewdSceneId != null) item.lewdSceneId = entry.lewdSceneId;
    if (entry.lewdImage) item.lewdImage = entry.lewdImage;
    byScript.set(scriptId, item);
    stories.push(item);
    for (const ownerId of item.characters) pushOwnerStory(ownerId, item.id);
    return item;
  };

  // 1. 图鉴 H 回想（album）
  const lewdList = (data.lewd || []) as any[];
  for (const lewd of lewdList) {
    if (!lewd || !lewd.story_file) continue;
    const scriptId = normalizeScriptId(lewd.story_file);
    if (!scriptSet.has(scriptId)) continue;
    const sceneName = String(lewd.scene_name || '').trim();
    const division = String(lewd.scene_division || 'card');
    const owner = resolveOwnerByName(sceneName) || (division === 'event' ? 'group-event' : 'group-cards');
    const sceneId = lewd.lewd_scene_id != null ? Number(lewd.lewd_scene_id) : null;
    addStory({
      scriptId,
      owner,
      linked: [owner],
      category: 'album',
      title: sceneName || scriptId.split('/').pop() || 'H 回想',
      label: sceneName,
      groupLabel: division === 'event' ? '活动回想' : '图鉴回想',
      adult: true,
      lewdSceneId: Number.isFinite(sceneId as number) ? sceneId : null,
      lewdImage: sceneId != null && Number.isFinite(sceneId) ? `scene/s/${sceneId}.jpg` : ''
    });
  }

  // 2. 逆ナン剧情（nampa 主剧本 + select + 分支）
  const nampaMains = scriptPaths
    .map(scriptId => { const m = /^nampa\/nampa_(\d+)_(\d+)$/.exec(scriptId); return m ? { scriptId, hid: m[1], step: m[2] } : null; })
    .filter(Boolean) as { scriptId: string; hid: string; step: string }[];
  nampaMains.sort((a, b) => Number(a.hid) - Number(b.hid) || Number(a.step) - Number(b.step));
  for (const main of nampaMains) {
    const ownerId = canonicalSprite(main.hid);
    const chara = charMap.get(ownerId);
    if (!chara) continue;
    const selectScriptId = `nampa/nampa_select_${main.hid}_${main.step}`;
    const selectScript = selectScripts[selectScriptId];
    const scripts = [main.scriptId];
    let select: any = undefined;
    if (selectScriptId && scriptSet.has(selectScriptId)) {
      scripts.push(selectScriptId);
      const choices = selectScript ? resolveSelectChoices(selectScript, main.hid, main.step, scriptSet) : [];
      for (const c of choices) if (c.exists && !scripts.includes(c.scriptId)) scripts.push(c.scriptId);
      select = {
        scriptId: selectScriptId,
        file: `stories/${storyFileId(selectScriptId)}.json`,
        choices: choices.map(c => ({
          answer: c.answer,
          scriptId: c.scriptId,
          file: c.exists ? `stories/${storyFileId(c.scriptId)}.json` : null
        }))
      };
    }
    addStory({
      scriptId: main.scriptId,
      owner: ownerId,
      linked: [ownerId],
      category: 'nampa',
      title: `${chara.name} · 逆ナン ${main.step}`,
      label: `第${main.step}话`,
      groupLabel: chara.name,
      adult: true,
      scripts,
      select,
      heroineId: ownerId
    });
  }

  // 3. 主线/区域/活动/教程
  const questStories: any[] = [];
  for (const scriptId of scriptPaths) {
    if (byScript.has(scriptId)) continue;
    let m: RegExpExecArray | null;
    if ((m = /^quest\/quest_pro_(\d+)$/.exec(scriptId))) {
      questStories.push({ scriptId, owner: 'group-main', category: 'quest', title: `主线剧情 第${m[1]}话`, label: `pro_${m[1]}`, groupLabel: '主线剧情', sort: Number(m[1]) * 10 + 0 });
    } else if ((m = /^quest\/quest_clear_(\d+)$/.exec(scriptId))) {
      questStories.push({ scriptId, owner: 'group-main', category: 'quest', title: `主线剧情 第${m[1]}话（后篇）`, label: `clear_${m[1]}`, groupLabel: '主线剧情', sort: Number(m[1]) * 10 + 1 });
    } else if ((m = /^quest\/quest_area_(\d+)_(\d+)$/.exec(scriptId))) {
      questStories.push({ scriptId, owner: 'group-main', category: 'quest', title: `区域剧情 ${m[1]}-${m[2]}`, label: `area_${m[1]}_${m[2]}`, groupLabel: '区域剧情', sort: 100000 + Number(m[1]) * 100 + Number(m[2]) });
    } else if ((m = /^event\/raid\/quest_first_(\d+)$/.exec(scriptId))) {
      questStories.push({ scriptId, owner: 'group-event', category: 'event', title: `活动剧情 #${m[1]}`, label: `raid_${m[1]}`, groupLabel: '活动剧情', sort: Number(m[1]) });
    } else if ((m = /^tutorial\/tyu(\d+)$/.exec(scriptId))) {
      questStories.push({ scriptId, owner: 'group-main', category: 'tutorial', title: `新手教程 #${m[1]}`, label: `tyu_${m[1]}`, groupLabel: '新手教程', sort: Number(m[1]) });
    }
  }
  questStories.sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.sort - b.sort || a.scriptId.localeCompare(b.scriptId));
  for (const q of questStories) {
    addStory({
      scriptId: q.scriptId, owner: q.owner, linked: [q.owner], category: q.category, title: q.title,
      label: q.label, groupLabel: q.groupLabel, adult: false
    });
  }

  stories.sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.scriptId.localeCompare(b.scriptId));

  return { characters, stories };
}
