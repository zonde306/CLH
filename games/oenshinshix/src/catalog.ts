import { CocosBundle } from './cocos.ts';
import { apiCall, apiProbe, mapLimit } from './source.ts';
import type { MutableSession } from './source.ts';

export interface CatalogCharacter {
  id: string;
  kind: 'unit' | 'main' | 'side' | 'special' | 'extra';
  name: string;
  nameJp?: string;
  unitId?: string;
  rarity?: number;
  iconPathHint?: string;
  coverBgHint?: string;
  stories: string[];
}

export interface CatalogStory {
  id: string;
  scriptId: string;
  title: string;
  character: string;
  characters: string[];
  category: string;
  categoryLabel: string;
  adult: boolean;
  dialogue?: number;
  voiceTotal?: number;
}

export interface FullCatalog {
  version: 1;
  game: 'oenshinshix';
  updatedAt: string;
  bundleVer: string;
  characters: CatalogCharacter[];
  stories: CatalogStory[];
  stats: { units: number; scriptsInBundle: number; stories: number };
}

export const unitCardId = (unitId: unknown) => `u_${String(unitId)}`;

function cleanUnitDisplay(u: any): string {
  const initial = String(u?.initial_name || '').trim();
  const name = String(u?.unit_name || u?.m_unit_id || '').trim();
  return initial && !name.includes(initial.replace(/^\[|\]$/g, '')) ? `${initial}${name}` : name;
}

function stripEpisodeSuffix(text: string): string {
  return String(text || '').replace(/[　 ]*第\s*[0-9０-９一二三四五六七八九十]+\s*話.*$/, '').trim();
}

export async function fetchFullCatalog(
  fetchResource: any,
  session: MutableSession,
  root: string,
  onProgress: (patch: Record<string, unknown>) => void = () => {}
): Promise<FullCatalog> {
  const bundle = new CocosBundle(root, fetchResource);
  await bundle.init({ onProgress: m => onProgress({ phase: 'client', note: m }) });

  // 1. 基础 API 与鉴权校验
  onProgress({ phase: 'catalog', checked: 0, targets: 4, state: 'running' });
  const bookQuestsRes = await apiCall(fetchResource, session, '/api/book/getQuestList', {}, { timeoutMs: 60000, retries: 2 });
  const questListRes = await apiCall(fetchResource, session, '/api/quest/getList', { is_trial: 0 }, { timeoutMs: 60000, retries: 2 }).catch(() => ({ data: null as any }));
  const sideListRes = await apiCall(fetchResource, session, '/api/sidestory/list', {}, { timeoutMs: 60000, retries: 2 }).catch(() => ({ data: null as any }));

  const unitListRes = await apiCall(fetchResource, session, '/api/book/getUnitList', {}, { timeoutMs: 120000, retries: 3 });
  const unitList: any[] = unitListRes.data?.result?.unit_list || [];
  const unitMap = new Map<string, any>();
  for (const u of unitList) unitMap.set(String(u.m_unit_id), u);
  onProgress({ phase: 'catalog', checked: 1, targets: 4, note: `武将列表 ${unitList.length} 人`, state: 'running' });

  // 纯数字剧本全集（3,095 篇）：scriptId -> uidx
  const pureScripts = new Map<string, number>();
  const sideOrgIds = new Set<number>();
  for (const [p, u] of bundle.pathToUidx) {
    if (!p.startsWith('adventure/json/')) continue;
    const fn = p.slice('adventure/json/'.length);
    if (/^\d{4,12}$/.test(fn)) {
      pureScripts.set(fn, u);
      if (fn.length === 7 && fn.startsWith('2')) {
        const org = Number(fn.slice(0, 5));
        if (org >= 20000 && org < 30000) sideOrgIds.add(org);
      }
    }
  }

  const characters = new Map<string, CatalogCharacter>();
  const storyMap = new Map<string, CatalogStory>();

  // 所有 unitList 里的武将都建角色卡（无 H 剧的武将也有全身立绘与可能关联的支线）
  for (const u of unitList) {
    const id = unitCardId(u.m_unit_id);
    characters.set(id, {
      id, kind: 'unit', name: cleanUnitDisplay(u), nameJp: String(u.unit_name_kana || '').trim(),
      unitId: String(u.m_unit_id), rarity: Number(u.rarity || 0),
      iconPathHint: `sprite/unit/face_256/ic_${u.m_unit_id}_1`,
      stories: []
    });
  }

  function addStory(st: CatalogStory) {
    const prev = storyMap.get(st.id);
    if (!prev) {
      storyMap.set(st.id, { ...st, characters: [...new Set(st.characters.filter(Boolean))] });
    } else {
      // 合并交叉引用角色
      prev.characters = [...new Set([...prev.characters, ...st.characters].filter(Boolean))];
      if (prev.title.startsWith('剧情 ') && !st.title.startsWith('剧情 ')) prev.title = st.title;
      if (prev.categoryLabel.startsWith('支线剧情 ') && !st.categoryLabel.startsWith('支线剧情 ')) {
        prev.categoryLabel = st.categoryLabel;
        prev.category = st.category;
      }
      if (st.adult && !prev.adult) prev.adult = true;
    }
  }

  // 2. 主线任务列表（合并 book/getQuestList 与 quest/getList 三组）
  const mainQuestIds: number[] = [];
  const questMeta = new Map<number, any>();
  const pushQ = (q: any) => {
    const qid = Number(q?.m_quest_id);
    if (!qid || questMeta.has(qid)) return;
    questMeta.set(qid, q);
    mainQuestIds.push(qid);
  };
  for (const q of bookQuestsRes.data?.result?.quest_data || []) pushQ(q);
  for (const q of questListRes.data?.result?.quest_data || []) pushQ(q);
  for (const q of questListRes.data?.result?.quest_data_part2 || []) pushQ(q);
  for (const q of bookQuestsRes.data?.result?.other_quest || []) pushQ(q);
  for (const q of questListRes.data?.result?.other_quest || []) pushQ(q);
  // 按 part1 (1101..) -> part2 (11101..) -> 其他 (1001) 排序：保持服务端顺序已合理

  // 推断锁定卷的名称（下一卷的 lock_text 第一行是该卷解锁所需的前一卷「XX編 N章」）
  const arcFromLockText = (lockText: unknown) => {
    const firstLine = String(lockText || '').split('\n')[0].trim();
    const m = firstLine.match(/^(.+?)\s*\d+\s*章.*$/);
    return m ? m[1].trim() : '';
  };
  const nextArcByQuest = new Map<number, string>();
  for (let i = 0; i < mainQuestIds.length; i++) {
    const cur = mainQuestIds[i];
    const nxt = questMeta.get(mainQuestIds[i + 1]);
    const nameFromNext = nxt ? arcFromLockText(nxt.lock_text) : '';
    if (nameFromNext && !nextArcByQuest.has(cur)) nextArcByQuest.set(cur, nameFromNext);
  }

  onProgress({ phase: 'catalog', checked: 2, targets: 4, note: `拉取主线 ${mainQuestIds.length} 卷章节`, state: 'running' });

  const probeTasks: (() => Promise<void>)[] = [];
  for (const qid of mainQuestIds) {
    const qMeta = questMeta.get(qid) || {};
    const cardId = `main_${qid}`;
    characters.set(cardId, {
      id: cardId, kind: 'main', name: nextArcByQuest.get(qid) || `主线剧情 ${qid}`,
      coverBgHint: String(qMeta.chapter_bg_image || ''), stories: []
    });

    probeTasks.push(async () => {
      const chRes = await apiProbe(fetchResource, session, '/api/book/getChapterList', { m_quest_id: qid });
      const chList: any[] = chRes.ok ? (chRes.data?.result?.chapter_list || []) : [];
      const chInfo = new Map<string, { label: string; arcName: string }>();
      for (const ch of chList) {
        const mc = String(ch.m_chapter_id ?? '');
        const cn = String(ch.chapter_name || '').trim();
        chInfo.set(mc, { label: cn, arcName: String(ch.name || '').trim() });
      }
      // 卡片名优先用章节列表中非「プロローグ」的官方篇章名
      const officialArc = chList.find(c => c.name && c.name !== 'プロローグ')?.name || chList[0]?.name;
      const card = characters.get(cardId)!;
      if (officialArc) card.name = String(officialArc);
      else if (qid === 1001) card.name = '『戦国†恋姫』回想';
      else if (!card.name || card.name === `主线剧情 ${qid}`) card.name = nextArcByQuest.get(qid) || `主线剧情 ${qid}`;

      const candidates = new Set<string>();
      for (const ch of chList) candidates.add(String(ch.m_chapter_id ?? ''));
      // 未解锁或额外隐藏章节探测
      if (qid === 1001) {
        for (let k = 1; k <= 20; k++) candidates.add(String(k));
      } else {
        const base = Math.max(1, Math.floor((qid % 10000) / 100) - 10);
        const maxBase = chList.length ? Math.max(...[...candidates].map(c => Number(c) ? Math.floor(Number(c) / 100) : base)) : base;
        for (let b = base; b <= maxBase; b++) {
          for (let k = 1; k <= (chRes.ok ? 22 : 28); k++) candidates.add(String(b * 100 + k));
        }
      }

      const foundCh = new Map<string, any[]>();
      const mcArr = [...candidates];
      await mapLimit(mcArr, 4, async mc => {
        const r = await apiProbe(fetchResource, session, '/api/book/getAdvList', { m_quest_id: qid, m_chapter_id: mc === '' ? '' : Number(mc) });
        const files = r.ok ? (r.data?.result?.adv_files || []) : [];
        if (files.length) foundCh.set(mc, files);
      });

      const arcName = card.name;
      for (const [mc, files] of foundCh) {
        const info = chInfo.get(mc);
        const chLabel = info?.label || (mc === '' ? '序章・秘話' : (Number(mc) ? `${Number(mc) % 100}章` : ''));
        const cat = `${cardId}_c_${mc === '' ? 'pro' : mc}`;
        const catLabel = mc === '' ? `${arcName} · 序章・秘話` : (chLabel && chLabel !== 'ステージ' ? `${arcName} · ${chLabel}` : `${arcName} · ${chLabel || mc}`);
        for (const ep of files) {
          const sid = String(ep.file_name || '');
          if (!/^\d+$/.test(sid)) continue;
          const epName = String(ep.name || '').trim() || `剧情 ${sid}`;
          const title = chLabel && chLabel !== 'ステージ' ? `${chLabel}・${epName}` : `${arcName}・${epName}`;
          addStory({
            id: sid, scriptId: sid, title, character: cardId,
            characters: [cardId], category: cat, categoryLabel: catLabel, adult: false
          });
        }
      }
    });
  }

  // 支线：先批量获取 chapterList（少数可见活动直接给官方章节名）与 sidestory/top
  const sideOrgArr = [...sideOrgIds].sort((a, b) => a - b);
  const sideList = sideListRes.data?.result?.quest_list || [];
  const orgToMq = new Map<number, number>();
  for (const s of sideList) {
    const org = Number(s.org_quest_id);
    if (org) orgToMq.set(org, Number(s.m_quest_id));
  }
  for (const org of sideOrgArr) if (!orgToMq.has(org)) orgToMq.set(org, org + 70000);

  onProgress({ phase: 'catalog', checked: 3, targets: 4, note: `准备支线 ${sideOrgArr.length} 组`, state: 'running' });

  const sideMeta = new Map<number, { chs: any[]; half: number | null; lat: number | null; unitId: string | null }>();
  await mapLimit(sideOrgArr, 24, async org => {
    const mq = orgToMq.get(org)!;
    const [chR, topR] = await Promise.all([
      apiProbe(fetchResource, session, '/api/book/getChapterList', { m_quest_id: mq }),
      apiProbe(fetchResource, session, '/api/sidestory/top', { quest_id: mq })
    ]);
    const chs = chR.ok ? (chR.data?.result?.chapter_list || []) : [];
    const half = topR.ok ? (topR.data?.result?.half_stage?.chapter_id ?? null) : null;
    const lat = topR.ok ? (topR.data?.result?.latter_stage?.chapter_id ?? null) : null;
    const unitId = topR.ok && topR.data?.result?.character?.m_unit_id ? String(topR.data.result.character.m_unit_id) : null;
    sideMeta.set(org, { chs, half, lat, unitId });
  });

  // 支线 getAdvList 探测
  await mapLimit(sideOrgArr, 8, async org => {
    const mq = orgToMq.get(org)!;
    const meta = sideMeta.get(org)!;
    const cardId = `side_${org}`;
    const expectedIds: string[] = [];
    for (const fn of pureScripts.keys()) {
      if (fn.length === 7 && Number(fn.slice(0, 5)) === org) expectedIds.push(fn);
    }
    expectedIds.sort();

    const cand = new Set<number>();
    for (const ch of meta.chs) if (ch.m_chapter_id !== undefined && ch.m_chapter_id !== null) cand.add(Number(ch.m_chapter_id));
    for (const h of [meta.half, meta.half ? meta.half + 1 : null, meta.lat]) {
      if (h !== null && h !== undefined && Number(h)) {
        const base = Number(h);
        for (const d of [-1, 0, 1, 2]) if (base + d > 0) cand.add(base + d);
      }
    }
    if (!meta.half) for (const k of [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]) cand.add(k);
    for (const ch of meta.chs) if (ch.m_chapter_id !== undefined && ch.m_chapter_id !== null) {
      const b = Math.floor(Number(ch.m_chapter_id) / 10) * 10;
      for (let k = 0; k <= 10; k++) if (b + k > 0) cand.add(b + k);
    }

    const found = new Map<string, { name: string; mc: number }>();
    await mapLimit([...cand], 3, async mc => {
      const r = await apiProbe(fetchResource, session, '/api/book/getAdvList', { m_quest_id: mq, m_chapter_id: mc });
      const files = r.ok ? (r.data?.result?.adv_files || []) : [];
      for (const ep of files) {
        const sid = String(ep.file_name || '');
        if (!/^\d{7}$/.test(sid)) continue;
        if (!found.has(sid)) found.set(sid, { name: String(ep.name || '').trim(), mc });
      }
    });

    let arcName = '';
    for (const { name } of found.values()) {
      const s = stripEpisodeSuffix(name);
      if (s && !/^第\s*\d+\s*話$/.test(s) && !s.startsWith('ステージ')) { arcName = s; break; }
    }
    if (!arcName) {
      const chName = meta.chs.find(c => c.name && c.name !== 'ステージ')?.name;
      arcName = chName ? String(chName).trim() : `支线剧情 ${org}`;
    }

    const cardCharacters: string[] = [cardId];
    if (meta.unitId) {
      if (!unitMap.has(meta.unitId)) {
        characters.set(unitCardId(meta.unitId), { id: unitCardId(meta.unitId), kind: 'unit', name: `武将 ${meta.unitId}`, unitId: meta.unitId, stories: [] });
      }
      cardCharacters.push(unitCardId(meta.unitId));
    }
    // 若支线主角未在 unitList 且未被建卡则前面已建；给支线卡记录主角头像提示
    const featuredFace = meta.unitId ? `sprite/unit/face_256/ic_${meta.unitId}_1` : '';

    characters.set(cardId, {
      id: cardId, kind: 'side', name: arcName,
      iconPathHint: featuredFace || undefined,
      stories: []
    });

    const allIds = new Set<string>([...expectedIds, ...found.keys()]);
    const sortedIds = [...allIds].sort((a, b) => Number(a) - Number(b));
    for (const sid of sortedIds) {
      const info = found.get(sid);
      const epNum = Number(sid.slice(5));
      // 直接采用官方名（含第几话）最清晰；若未命中 API 则用 arcName・第N话
      const cleanTitle = info?.name || `${arcName}・第${epNum}话`;
      addStory({
        id: sid, scriptId: sid, title: cleanTitle,
        character: cardId, characters: cardCharacters,
        category: cardId, categoryLabel: arcName, adult: false
      });
    }
  });

  // 并行执行所有主线探测任务（5 卷 × 4 并发 = 最大 20 并发）
  await mapLimit(probeTasks, 5, task => task());
  onProgress({ phase: 'catalog', checked: 4, targets: 4, note: '汇总武将 H / 幕间与补漏脚本', state: 'running' });

  // 3. 武将 secret_adv_list（H 剧情 play_type=5、絆幕间 play_type=9）
  for (const u of unitList) {
    const list: any[] = u.secret_adv_list || [];
    if (!list.length) continue;
    const uid = String(u.m_unit_id);
    const cardId = unitCardId(uid);
    const shortName = String(u.unit_name || uid);
    list.forEach((s, idx) => {
      const sid = String(s.file_nm || s.m_adv_id || '');
      if (!sid || !/^\d+$/.test(sid)) return;
      const bond = Number(s.play_type) === 9;
      const label = bond ? '絆・幕间剧情' : 'H 剧情';
      const suffix = list.length > 1 ? ` ${idx + 1}` : '';
      addStory({
        id: sid, scriptId: sid, title: `${shortName}・${label}${suffix}`,
        character: cardId, characters: [cardId],
        category: bond ? 'unit_bond' : 'unit_h', categoryLabel: label, adult: !bond
      });
    });
  }

  // 4. 全集补漏：确保 adventure/json 下全部 3,095 个纯数字脚本 100% 进目录
  for (const sid of pureScripts.keys()) {
    if (storyMap.has(sid)) continue;
    if (sid.length === 10) {
      const prefix8 = sid.slice(0, 8);
      const cardId = 'u_extra';
      if (!characters.has(cardId)) {
        characters.set(cardId, { id: cardId, kind: 'extra', name: '其他武将 H・特别场景', stories: [] });
      }
      addStory({
        id: sid, scriptId: sid, title: `剧情 ${sid}（${prefix8}）`,
        character: cardId, characters: [cardId],
        category: `extra_${prefix8}`, categoryLabel: `系列 ${prefix8}`, adult: true
      });
    } else {
      const cardId = 'special';
      if (!characters.has(cardId)) {
        characters.set(cardId, { id: cardId, kind: 'special', name: '序章・秘話・其他篇章', stories: [] });
      }
      const p3 = sid.slice(0, 3);
      addStory({
        id: sid, scriptId: sid, title: `剧情 ${sid}`,
        character: cardId, characters: [cardId],
        category: `misc_${p3}`, categoryLabel: `篇章 ${p3} 系列`, adult: false
      });
    }
  }

  // 回填角色 stories 数组（按人物 H/絆在前，其余按 ID 数值升序）
  const finalStories = [...storyMap.values()].sort((a, b) => {
    const na = Number(a.id), nb = Number(b.id);
    if (na !== nb && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.id.localeCompare(b.id);
  });
  // 主线卡片内按章节与话数自然排（分类顺序由 category 分组在播放器中处理，这里按 title 自然排）
  for (const card of characters.values()) card.stories = [];
  for (const st of finalStories) {
    const ids = st.characters.length ? st.characters : [st.character];
    for (const cid of ids) {
      const card = characters.get(cid);
      if (card && !card.stories.includes(st.id)) card.stories.push(st.id);
    }
  }

  return {
    version: 1, game: 'oenshinshix', updatedAt: new Date().toISOString(), bundleVer: bundle.bundleVer,
    characters: [...characters.values()], stories: finalStories,
    stats: { units: unitList.length, scriptsInBundle: pureScripts.size, stories: finalStories.length }
  };
}
