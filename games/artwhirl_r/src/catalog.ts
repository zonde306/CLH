import { storyFileId } from './source.ts';

export const GROUP_CARDS = [
  { id: 'group-main', name: '主线剧情', key: 'group-main' },
  { id: 'group-event', name: '活动与支线剧情', key: 'group-event' },
  { id: 'group-ruins', name: '遗迹与地下城剧情', key: 'group-ruins' }
];

export const CATEGORY_LABELS: Record<string, string> = {
  main: '主线剧情',
  chara: '角色剧情',
  event: '活动剧情',
  other: '其他关卡剧情',
  ruins: '遗迹剧情',
  dungeon: '地下城剧情',
  hstory: 'H 场景',
  episode: '图鉴小故事',
  adv: '图鉴剧情',
  galleryRuins: '图鉴遗迹回想'
};

export { parseSessionInput } from './session.ts';

interface StageGroupInfo {
  sys_id: number;
  res_id: string;
  name?: string;
  category: string;
  categoryId: number;
}

function charaIdFromScript(scriptId: string, charaIds: Set<string>): string | null {
  if (typeof scriptId !== 'string' || !scriptId.includes('/')) return null;
  const top = scriptId.split('/')[0];
  const candidates = [
    top,
    top.replace(/_(?:ep|ev|sp|st|h)\d*$/i, ''),
    top.split('_')[0]
  ];
  for (const candidate of candidates) if (charaIds.has(candidate)) return candidate;
  return null;
}

/** 由 API 原始响应构建本地目录（角色、分组卡、去重后的剧本索引）。 */
export function buildCatalog(data: {
  groupsByCategory: Record<string, any[]>;
  stages: StageGroupInfo[];
  storiesByGroupKey: Record<string, any[]>; // `${category}:${sys_id}` -> story[]
  hStoryList: any[];
  gallery: Record<string, any[]>;
  charaGroups: any[];
}) {
  const charaMap = new Map<string, any>();
  for (const g of data.charaGroups || []) {
    if (g && typeof g.res_id === 'string' && g.res_id) charaMap.set(g.res_id, g);
  }
  for (const g of data.groupsByCategory.chara || []) {
    if (g && typeof g.res_id === 'string' && !charaMap.has(g.res_id)) charaMap.set(g.res_id, g);
  }
  const charaIds = new Set(charaMap.keys());
  const characters: any[] = [];
  for (const [id, info] of [...charaMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const atlasMap = info.atlas_res_id || {};
    const seenRes = new Set<string>();
    const outfits: any[] = [];
    for (const [costume, atlasKey] of Object.entries(atlasMap).sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const resId: string = typeof atlasKey === 'string' && atlasKey ? atlasKey : id;
      if (seenRes.has(resId)) continue;
      seenRes.add(resId);
      outfits.push({
        costume: Number(costume),
        resId,
        label: Number(costume) === 0 ? '通常服装' : `服装 ${costume}`
      });
    }
    if (!outfits.length) outfits.push({ costume: 0, resId: id, label: '通常服装' });
    characters.push({
      id,
      key: id,
      name: info.name || id,
      kind: 'chara',
      outfits,
      storyIds: [],
      collected: false
    });
  }
  for (const card of GROUP_CARDS) {
    characters.push({ id: card.id, key: card.key, name: card.name, kind: 'group', outfits: [], storyIds: [], collected: false });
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

  const addStory = (entry: { scriptId: string; owner: string; linked: string[]; category: string; title: string; label?: string; groupLabel?: string; adult?: boolean }) => {
    const scriptId = entry.scriptId;
    if (!scriptId || !scriptId.includes('/')) return null;
    if (byScript.has(scriptId)) return byScript.get(scriptId);
    const id = storyFileId(scriptId);
    const categoryLabel = CATEGORY_LABELS[entry.category] || '剧情';
    const item = {
      id,
      scriptId,
      file: `stories/${id}.json`,
      title: uniqueTitle(entry.owner, entry.title),
      character: entry.owner,
      characters: [...new Set([entry.owner, ...(entry.linked || [])])],
      category: entry.category,
      categoryLabel,
      kindLabel: categoryLabel,
      label: entry.label || '',
      groupLabel: entry.groupLabel || '',
      adult: Boolean(entry.adult),
      tags: entry.adult ? ['含成人内容'] : []
    };
    byScript.set(scriptId, item);
    stories.push(item);
    return item;
  };

  const pushOwnerStory = (ownerId: string, storyId: string) => {
    const chara = characters.find(c => c.id === ownerId);
    if (chara && !chara.storyIds.includes(storyId)) chara.storyIds.push(storyId);
  };

  // 1. 关卡目录（主线/角色/活动/其他/遗迹/地下城）
  for (const stage of data.stages || []) {
    const groupList = data.groupsByCategory[stage.category] || [];
    const group = groupList.find(g => String(g.sys_id) === String(stage.sys_id)) || groupList[0];
    const groupName = group?.name || stage.category;
    const groupRes = group?.res_id || stage.category;
    const list = data.storiesByGroupKey[`${stage.category}:${stage.sys_id}`] || [];
    for (const raw of list) {
      const scriptId = String(raw?.res_id || '').trim();
      if (!scriptId.includes('/')) continue;
      const label = String(raw?.label || raw?.name || '').trim() || scriptId.split('/').pop() || '';
      let owner = 'group-event';
      let linked: string[] = [];
      let title = `${groupName} · ${label}`;
      if (stage.category === 'main') {
        owner = 'group-main';
        linked = ['group-main'];
      } else if (stage.category === 'chara' && charaIds.has(groupRes)) {
        owner = groupRes;
        linked = [owner];
        title = `${charaMap.get(owner)?.name || groupName} · ${label}`;
      } else if (stage.category === 'event') {
        const linkedChara = charaIdFromScript(scriptId, charaIds);
        owner = linkedChara || 'group-event';
        linked = linkedChara ? [linkedChara, 'group-event'] : ['group-event'];
      } else if (stage.category === 'ruins' || stage.category === 'dungeon') {
        owner = 'group-ruins';
        linked = ['group-ruins'];
      } else {
        owner = 'group-event';
        linked = ['group-event'];
      }
      const item = addStory({ scriptId, owner, linked, category: stage.category, title, label, groupLabel: groupName, adult: /_h$/i.test(scriptId) });
      if (item) pushOwnerStory(item.character, item.id);
    }
  }

  // 2. H 场景目录（补全关卡列表外的 H 剧本）
  for (const item of data.hStoryList || []) {
    const scriptId = String(item?.quest_story_res_id || '').trim();
    if (!scriptId.includes('/') || byScript.has(scriptId)) continue;
    const charaId = (charaIds.has(item.chara_res_id) ? item.chara_res_id : charaIdFromScript(scriptId, charaIds)) || null;
    const owner = charaId || 'group-event';
    const charaName = item.chara_name || (charaId ? charaMap.get(charaId)?.name : '') || 'H 场景';
    const sub = item.category || '基本ストーリー';
    const entry = addStory({
      scriptId,
      owner,
      linked: charaId ? [charaId] : [],
      category: 'hstory',
      title: `${charaName} · ${sub}`,
      label: scriptId.split('/').pop() || '',
      groupLabel: charaName,
      adult: true
    });
    if (entry) pushOwnerStory(entry.character, entry.id);
  }

  // 3. 图鉴列表（补全未在关卡列表出现的 episode/adv/h_story/ruins 剧本）
  const galleryKinds: Record<string, { category: string; label: string; adult?: boolean; fallbackOwner: string }> = {
    episode: { category: 'episode', label: '图鉴小故事', fallbackOwner: 'group-event' },
    adv: { category: 'adv', label: '图鉴剧情', fallbackOwner: 'group-event' },
    h_story: { category: 'hstory', label: '图鉴 H 回想', adult: true, fallbackOwner: 'group-event' },
    ruins: { category: 'galleryRuins', label: '图鉴遗迹回想', fallbackOwner: 'group-ruins' }
  };
  for (const [key, meta] of Object.entries(galleryKinds)) {
    for (const detail of data.gallery?.[key] || []) {
      const scriptId = String(detail?.quest_story_res_id || '').trim();
      if (!scriptId.includes('/') || byScript.has(scriptId)) continue;
      const charaId = charaIdFromScript(scriptId, charaIds);
      const owner = charaId || meta.fallbackOwner;
      const label = String(detail?.name || detail?.label || scriptId.split('/').pop() || '').trim();
      const entry = addStory({
        scriptId,
        owner,
        linked: charaId ? [charaId] : [],
        category: meta.category,
        title: `${label || meta.label}（${meta.label}）`,
        label,
        groupLabel: label || meta.label,
        adult: Boolean(meta.adult)
      });
      if (entry) pushOwnerStory(entry.character, entry.id);
    }
  }

  return { characters, stories };
}

export function groupKeysForCategory(category: string): string[] {
  if (category === 'main') return ['main'];
  if (category === 'chara') return ['chara'];
  if (category === 'event') return ['event'];
  if (category === 'ruins') return ['ruins', 'dungeon'];
  return ['other'];
}
