import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageRel, iconRel, audioRel, spineJsonRel } from '../shared/keys.ts';
import { Source, readJsonFile, writeJsonAtomic } from './source.ts';
import { runPythonOnce } from './unity.ts';
import { compileStoryLines, mergeCompiledSegments, type CompiledLine, type StoryCompileCtx } from './story.ts';

type Row = Record<string, unknown>;

export interface CatalogBuildResult {
  version: string;
  index: Row;
  catalogMeta: Row;
  stories: Map<string, Row>;
  scriptCount: number;
  coveredCount: number;
}

function ja(value: any): string {
  if (typeof value === 'string') return value;
  if (value && typeof value.ja === 'string') return value.ja;
  return '';
}

function storyIdFor(seed: string, used: Set<string>): string {
  const clean = seed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44).replace(/-+$/, '') || 'story';
  let n = 0;
  for (;;) {
    const h = crypto.createHash('sha1').update(seed + (n ? `:${n}` : '')).digest('hex').slice(0, 10);
    const id = `${clean}-${h}`;
    if (!used.has(id)) { used.add(id); return id; }
    n++;
  }
}

function iconRefFor(card: Row, fileLowerMap: Map<string, string>) {
  const rawAtlas = String(card.atlasName || '');
  const slash = rawAtlas.lastIndexOf('/');
  const rawBundle = slash > 0 ? rawAtlas.slice(0, slash) : '';
  const atlas = slash > 0 ? rawAtlas.slice(slash + 1) : '';
  const bundle = fileLowerMap.get(rawBundle.toLowerCase()) || rawBundle;
  return {
    bundle,
    atlas,
    sprite: String(card.iconName || card.id),
    fallbackBundle: String(card.tachieBundle || ''),
    fallbackAsset: String(card.tachieAsset || card.id),
  };
}

async function ensureScriptsMap(source: Source, force: boolean): Promise<Record<string, unknown[]>> {
  const outFile = path.join(source.cacheDir, 'scripts.json');
  if (!force && fs.existsSync(outFile)) {
    const cached = readJsonFile<Record<string, unknown[]>>(outFile, {});
    if (Object.keys(cached).length > 4000) return cached;
  }
  const fl = await source.getFileList();
  const bundles = fl.list
    .map(e => String(e.filename))
    .filter(n => n === 'event_ja' || n.endsWith('/event_ja'))
    .sort((a, b) => {
      if (a === b) return 0;
      if (a === 'event_ja') return -1;
      if (b === 'event_ja') return 1;
      return a.localeCompare(b);
    });
  const localPaths = await Promise.all(bundles.map(b => source.ensureBundle(b)));
  await runPythonOnce({ op: 'extract_scripts', bundlePaths: localPaths, outPath: outFile }, { timeoutMs: 300000 });
  return readJsonFile<Record<string, unknown[]>>(outFile, {});
}

export async function buildCatalogData(source: Source, options: { force?: boolean; progress?: (patch: Record<string, unknown>) => void } = {}): Promise<CatalogBuildResult> {
  const progress = options.progress || (() => {});
  const force = !!options.force;
  progress({ phase: '读取版本与资源清单', checked: 0, targets: 0 });
  const fl = await source.getFileList(force);
  const fileLowerMap = new Map<string, string>(fl.names.map(n => [n.toLowerCase(), n]));

  progress({ phase: '解密主数据表', checked: 0 });
  await source.ensureTables(force);
  const [charInfo, cardsRaw, charEvent, charGossip, charLines, branchRaw] = await Promise.all([
    source.readTable('CharInfo.json'),
    source.readTable('Card.json'),
    source.readTable('CharEvent.json'),
    source.readTable('CharGossip.json'),
    source.readTable('CharLines.json'),
    source.readTable('Map/branch.json'),
  ]);

  progress({ phase: '合并剧情脚本资源包', checked: 0 });
  const rawScripts = await ensureScriptsMap(source, force);
  const scriptsByLower = new Map<string, { name: string; raw: unknown[] }>();
  for (const [k, v] of Object.entries(rawScripts)) {
    if (Array.isArray(v)) scriptsByLower.set(k.toLowerCase(), { name: k, raw: v });
  }

  const cards = (Array.isArray(cardsRaw) ? cardsRaw : []) as Row[];
  const cardsById = new Map<number, Row>(cards.map(c => [Number(c.id), c]));
  const charInfoById = new Map<number, Row>((Array.isArray(charInfo) ? charInfo : []).map((r: Row) => [Number(r.id), r]));
  const charEvents: Row[] = (Array.isArray(charEvent) ? charEvent : []).filter((r: Row) => Number(r.cardID) > 0);
  const cardCvByFace = new Map<number, string>();
  for (const c of cards) if (typeof c.cv === 'string' && c.cv) cardCvByFace.set(Number(c.id), c.cv);
  const ctx: StoryCompileCtx = { fileLowerMap, bundleNames: fl.names, cardCvByFace };

  // Map base character id for any card id (skins fold into their originIDBind).
  const ownerOfCard = (cardId: number): number => {
    const c = cardsById.get(cardId);
    if (c && Number(c.originIDBind) > 0 && cardsById.has(Number(c.originIDBind))) return Number(c.originIDBind);
    return cardId;
  };

  const charIds = new Set<number>();
  for (const id of charInfoById.keys()) if (id > 0 && cardsById.has(id)) charIds.add(id);
  for (const ce of charEvents) {
    const cid = Number(ce.cardID);
    const owner = ownerOfCard(cid);
    if (cardsById.has(cid) && cardsById.has(owner)) charIds.add(owner);
  }
  const skinsByOrigin = new Map<number, Row[]>();
  for (const c of cards) {
    const origin = ownerOfCard(Number(c.id));
    if (origin !== Number(c.id) && charIds.has(origin)) {
      if (!skinsByOrigin.has(origin)) skinsByOrigin.set(origin, []);
      skinsByOrigin.get(origin)!.push(c);
    }
  }

  const ceByCard = new Map<number, Row[]>();
  for (const ce of charEvents) {
    const k = Number(ce.cardID);
    if (!ceByCard.has(k)) ceByCard.set(k, []);
    ceByCard.get(k)!.push(ce);
  }

  // Compile each referenced script once and memoize during build.
  type CompiledHit = { key: string; name: string; res: ReturnType<typeof compileStoryLines> };
  const compiledCache = new Map<string, CompiledHit | null>();
  const compileOne = (scriptName: string): CompiledHit | null => {
    const key = String(scriptName || '').trim().toLowerCase();
    if (!key) return null;
    if (compiledCache.has(key)) return compiledCache.get(key) ?? null;
    const entry = scriptsByLower.get(key);
    const res = entry ? compileStoryLines(entry.raw, ctx) : null;
    const hit: CompiledHit | null = res && entry ? { key, name: entry.name, res } : null;
    compiledCache.set(key, hit);
    return hit;
  };

  const stories: Map<string, Row> = new Map();
  const storiesIndex: Row[] = [];
  const usedIds = new Set<string>();
  const coveredScripts = new Set<string>();
  const voiceLabels: Record<string, string> = {};
  const clipsByVoiceBundle = new Map<string, Map<string, { u: string; clip: string; label: string }>>();

  const recordVoice = (ln: CompiledLine) => {
    if (!ln.v) return;
    const idx = ln.v.lastIndexOf('/');
    if (idx <= 0) return;
    const b = ln.v.slice(0, idx), clip = ln.v.slice(idx + 1);
    const vk = `${b.toLowerCase()}\n${clip.toLowerCase()}`;
    const text = (ln.t || '').replace(/\s+/g, ' ').trim();
    const label = (ln.n ? `${ln.n}：` : '') + (text || clip).slice(0, 52);
    if (!voiceLabels[vk]) voiceLabels[vk] = label;
    const bl = b.toLowerCase();
    if (!clipsByVoiceBundle.has(bl)) clipsByVoiceBundle.set(bl, new Map());
    const cm = clipsByVoiceBundle.get(bl)!;
    if (!cm.has(clip.toLowerCase())) cm.set(clip.toLowerCase(), { u: ln.v, clip, label: label.slice(0, 60) });
  };

  interface StoryInput {
    seed: string;
    title: string;
    character: string;
    category: string;
    categoryLabel: string;
    adult?: boolean;
    segments: Array<{ script: string; label?: string }>;
  }

  const addStory = (s: StoryInput): boolean => {
    const segs: Array<{ label?: string; result: ReturnType<typeof compileStoryLines> }> = [];
    const keys: string[] = [];
    for (const seg of s.segments) {
      const hit = compileOne(seg.script);
      if (hit && hit.res.lines.length) {
        segs.push({ label: seg.label, result: hit.res });
        keys.push(hit.key);
      }
    }
    if (!segs.length) return false;
    const merged = mergeCompiledSegments(segs.map((x, i) => ({ label: i > 0 ? (x.label || '') : '', result: x.result })));
    const id = storyIdFor(s.seed, usedIds);
    const file = `stories/${id}.json`;
    const cast: Record<string, { n: string; sb?: string; sa?: string; tb?: string; ta?: string }> = {};
    for (const face of merged.faces) {
      if (face === 99999) continue;
      const card = cardsById.get(face);
      const rawName = card ? ja(card.name) : '';
      let name = rawName;
      if (!rawName || rawName === '<name>') name = face === 1000 ? '主人公' : '';
      const sb = String(card?.tachieSpineBundle || '');
      const sa = String(card?.tachieSpineAsset || '');
      const tb = String(card?.tachieBundle || '');
      const ta = String(card?.tachieAsset || '');
      cast[String(face)] = { n: name, sb: sb || undefined, sa: sa || undefined, tb: tb || undefined, ta: ta || undefined };
    }
    for (const ln of merged.lines) recordVoice(ln);
    for (const k of keys) coveredScripts.add(k);

    stories.set(file, { id, title: s.title, character: s.character, lines: merged.lines, cast });
    storiesIndex.push({
      id, file,
      title: s.title,
      character: s.character,
      category: s.category,
      categoryLabel: s.categoryLabel,
      adult: !!s.adult,
      tags: ['内置', s.adult ? '含成人内容' : '全年龄', '完整'],
      dialogue: merged.dialogue,
      voiceTotal: merged.voiceTotal,
      downloaded: true,
      complete: true,
      builtIn: true,
    });
    return true;
  };

  progress({ phase: '编译角色好感剧情', checked: 0, targets: charEvents.length });
  // 1. CharEvent type 0 (好感剧情，type 字段缺省为 0)
  const type0 = charEvents.filter(ce => Number(ce.type || 0) === 0).sort((a, b) => Number(a.cardID) - Number(b.cardID) || Number(a.order || 0) - Number(b.order || 0));
  for (const ce of type0) {
    const cardId = Number(ce.cardID);
    const owner = ownerOfCard(cardId);
    if (!charIds.has(owner)) continue;
    const evName = String(ce.eventName || '').trim();
    if (!evName) continue;
    addStory({
      seed: `ce-${ce.id || cardId}-${evName}`,
      title: ja(ce.title) || evName,
      character: String(owner),
      category: 'char',
      categoryLabel: '角色好感',
      adult: Number(ce.isAdult || 0) === 1,
      segments: [{ script: evName }],
    });
  }

  // 2. CharEvent type 1 ↔ branch.json (战前 + 战后合并)
  const branchRows: Row[] = Array.isArray(branchRaw) ? branchRaw : [];
  const branchByQuest = new Map<string, Row>(branchRows.map(b => [String(b.questID), b]));
  const type1 = charEvents.filter(ce => Number(ce.type || 0) === 1).sort((a, b) => Number(a.cardID) - Number(b.cardID) || Number(a.order || 0) - Number(b.order || 0));
  for (const ce of type1) {
    const cardId = Number(ce.cardID);
    const owner = ownerOfCard(cardId);
    if (!charIds.has(owner)) continue;
    const b = branchByQuest.get(String(ce.id));
    const segments: Array<{ script: string; label?: string }> = [];
    if (b?.story) segments.push({ script: String(b.story), label: '戦闘前' });
    if (b?.endStory) segments.push({ script: String(b.endStory), label: b?.story ? `${ja(b.questName) || '戦闘後'}` : '戦闘後' });
    if (!segments.length && ce.eventName) segments.push({ script: String(ce.eventName) });
    if (!segments.length) continue;
    addStory({
      seed: `branch-${ce.id}-${cardId}`,
      title: ja(ce.title) || ja(b?.questName) || String(ce.id),
      character: String(owner),
      category: 'branch',
      categoryLabel: '个人支线',
      adult: Number(ce.isAdult || 0) === 1,
      segments,
    });
  }

  // 3. CharGossip (看板小剧场)
  progress({ phase: '编译支线、小剧场与地图剧情' });
  const gossips: Row[] = Array.isArray(charGossip) ? charGossip : [];
  gossips.sort((a, b) => Number(a.cardID) - Number(b.cardID) || Number(a.counter || 0) - Number(b.counter || 0));
  for (const g of gossips) {
    const cardId = Number(g.cardID);
    if (!cardId || !scriptsByLower.has(String(g.eventName || '').toLowerCase())) continue;
    const owner = ownerOfCard(cardId);
    const charName = ja(cardsById.get(owner)?.name) || String(cardId);
    addStory({
      seed: `gossip-${g.eventName}`,
      title: `${charName} · 小劇場 ${g.counter || ''}`.trim(),
      character: String(owner),
      category: 'gossip',
      categoryLabel: '看板小剧场',
      adult: Number(g.isAdult || 0) === 1,
      segments: [{ script: String(g.eventName) }],
    });
  }

  // 4. Map 主线与活动剧情按 (表, areaID) 章节聚合
  const tablesDir = path.join(source.cacheDir, 'tables');
  const mapFiles = fs.existsSync(tablesDir)
    ? fs.readdirSync(tablesDir).filter(f => f.startsWith('Map__') && f.endsWith('.json')).sort()
    : [];
  for (const mf of mapFiles) {
    if (mf === 'Map__branch.json' || mf === 'Map__BattleArea.json') continue;
    const isMain = mf === 'Map__90000.json' || mf === 'Map__hard_0001.json';
    const rows = readJsonFile<Row[]>(path.join(tablesDir, mf), []);
    if (!Array.isArray(rows)) continue;
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const key = String(r.areaID ?? '0');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(r);
    }
    const groupEntries = [...groups.entries()].sort((a, b) => Number(a[0]) - Number(b[0]) || a[0].localeCompare(b[0]));
    const tableTag = mf.replace(/^Map__|\.json$/g, '');
    for (const [areaId, group] of groupEntries) {
      const segCount = group.reduce((acc, r) => acc + (r.story ? 1 : 0) + (r.endStory ? 1 : 0), 0);
      if (group.length > 8 || segCount > 8) {
        // Big area groups (e.g. whole main campaign under one areaID) -> one entry per quest for clean navigation.
        let qi = 0;
        for (const r of group) {
          const qn = ja(r.questName).trim();
          const st = String(r.story || '').trim(), en = String(r.endStory || '').trim();
          const segments: Array<{ script: string; label?: string }> = [];
          if (st && scriptsByLower.has(st.toLowerCase())) segments.push({ script: st, label: '戦闘前' });
          if (en && scriptsByLower.has(en.toLowerCase())) segments.push({ script: en, label: qn ? `${qn}（戦闘後）` : '戦闘後' });
          if (!segments.length) continue;
          addStory({
            seed: `mapq-${tableTag}-${areaId}-${r.questID ?? qi}`,
            title: `${tableTag === 'hard_0001' ? 'ハード ' : ''}${qn || st || en}`,
            character: 'main',
            category: isMain ? 'main' : 'event',
            categoryLabel: isMain ? '主线剧情' : '活动剧情',
            adult: isMain ? false : Number(r.isAdult || 0) === 1,
            segments,
          });
          qi++;
        }
        continue;
      }
      const segments: Array<{ script: string; label?: string }> = [];
      const scriptNames: string[] = [];
      let adult = false;
      for (const r of group) {
        const qn = ja(r.questName).trim();
        if (Number(r.isAdult || 0) === 1) adult = true;
        const st = String(r.story || '').trim(), en = String(r.endStory || '').trim();
        const stOk = st && scriptsByLower.has(st.toLowerCase()), enOk = en && scriptsByLower.has(en.toLowerCase());
        if (stOk) {
          segments.push({ script: st, label: qn || st });
          scriptNames.push(st);
        }
        if (enOk) {
          segments.push({ script: en, label: qn ? `${qn}（戦闘後）` : '戦闘後' });
          scriptNames.push(en);
        }
      }
      if (!segments.length) continue;
      const firstTitle = ja(group[0]?.questName).trim() || scriptNames[0];
      const title = segments.length > 1 ? `${firstTitle}（全${segments.length}話）` : firstTitle;
      addStory({
        seed: `map-${tableTag}-${areaId}`,
        title: isMain ? `${tableTag === 'hard_0001' ? 'ハード ' : ''}${title}` : title,
        character: 'main',
        category: isMain ? 'main' : 'event',
        categoryLabel: isMain ? '主线剧情' : '活动剧情',
        adult: isMain ? false : adult,
        segments,
      });
    }
  }

  // 5. Unclaimed leftovers grouped cleanly so 4851 scripts are 100% covered.
  const claimedLower = new Set<string>(coveredScripts);
  const unclaimed = [...scriptsByLower.entries()]
    .filter(([k]) => !claimedLower.has(k))
    .sort((a, b) => a[1].name.localeCompare(b[1].name));
  const leftoverGossip = new Map<number, Array<{ name: string; counter: number }>>();
  for (const [key, entry] of unclaimed) {
    const m = /^(\d{4})_gossip_(\d+)$/i.exec(entry.name);
    const cid = m ? Number(m[1]) : 0;
    if (m && charIds.has(ownerOfCard(cid))) {
      const owner = ownerOfCard(cid);
      if (!leftoverGossip.has(owner)) leftoverGossip.set(owner, []);
      leftoverGossip.get(owner)!.push({ name: entry.name, counter: Number(m[2]) });
      continue;
    }
    // Unclaimed personal story scripts named <cardId>_<suffix> -> put under that character.
    const pm = /^(\d{4})_([0-9a-zA-Z]+)$/.exec(entry.name);
    if (pm && cardsById.has(Number(pm[1]))) {
      const owner = ownerOfCard(Number(pm[1]));
      if (charIds.has(owner)) {
        const cName = ja(cardsById.get(owner)?.name).replace(/<[^>]*>/g, '') || pm[1];
        addStory({
          seed: `charleft-${key}`,
          title: `${cName} · ${pm[2].toUpperCase()} 回想`,
          character: String(owner),
          category: 'char',
          categoryLabel: '角色好感',
          segments: [{ script: entry.name }],
        });
        continue;
      }
    }
    // Side chapters like 1_S / 1_A belong to main story.
    if (/^\d+_[A-Za-z0-9]+$/.test(entry.name) && Number(entry.name.split('_')[0]) < 100) {
      addStory({
        seed: `mainleft-${key}`,
        title: entry.name,
        character: 'main',
        category: 'main',
        categoryLabel: '主线剧情',
        segments: [{ script: entry.name }],
      });
      continue;
    }
    addStory({
      seed: `extra-${key}`,
      title: /prologue/i.test(entry.name) ? 'プロローグ' : entry.name,
      character: 'main',
      category: 'extra',
      categoryLabel: '序章与其他',
      segments: [{ script: entry.name }],
    });
  }
  for (const [cid, list] of leftoverGossip) {
    list.sort((a, b) => a.counter - b.counter);
    const charName = ja(cardsById.get(cid)?.name) || String(cid);
    addStory({
      seed: `leftover-gossip-${cid}`,
      title: `${charName} · 小劇場（補完）`,
      character: String(cid),
      category: 'gossip',
      categoryLabel: '看板小剧场',
      segments: list.map(x => ({ script: x.name, label: x.name })),
    });
  }

  // Second pass: voices per character (CharLines touch voices + story voices) and portraits/cg/motions.
  const voiceLabelsByBundle = clipsByVoiceBundle;
  const skeletons: Row[] = [];
  const icons: Record<string, ReturnType<typeof iconRefFor>> = {};
  const characters: Row[] = [];

  for (const cid of [...charIds].sort((a, b) => a - b)) {
    const baseCard = cardsById.get(cid)!;
    const family = [baseCard, ...(skinsByOrigin.get(cid) || [])].sort((a, b) => {
      if (Number(a.id) === cid) return -1;
      if (Number(b.id) === cid) return 1;
      return Number(a.id) - Number(b.id);
    });
    const info = charInfoById.get(cid);
    const name = ja(baseCard.name).replace(/<[^>]*>/g, '').trim() || `角色 ${cid}`;

    icons[String(cid)] = iconRefFor(baseCard, fileLowerMap);

    const portraits: Row[] = [];
    for (const fc of family) {
      const fid = Number(fc.id);
      const fcName = fid === cid ? '' : `${ja(fc.name)} · `;
      const tsb = String(fc.tachieSpineBundle || ''), tsa = String(fc.tachieSpineAsset || '');
      if (tsb && tsa) {
        const modelId = `p${fid}`;
        const defaultIdle = String(fc.tachieSpineDefaultAnimateIdle || 'idle');
        skeletons.push({
          id: modelId, kind: 'portrait', character: String(cid), bundle: tsb, asset: tsa,
          defaultIdle, defaultAnimation: defaultIdle, animations: [defaultIdle], skins: [],
        });
        portraits.push({ phase: `spine-${fid}`, label: `${fcName || ''}Spine 立绘`, model: modelId, downloaded: false });
      }
      const nsb = String(fc.tachieSpineNormalBundle || ''), nsa = String(fc.tachieSpineNormalAsset || '');
      if (nsb && nsa && (nsb !== tsb || nsa !== tsa)) {
        const modelId = `pn${fid}`;
        const defaultIdle = String(fc.tachieSpineNormalDefaultAnimateIdle || fc.tachieSpineDefaultAnimateIdle || 'idle');
        skeletons.push({
          id: modelId, kind: 'portrait', character: String(cid), bundle: nsb, asset: nsa,
          defaultIdle, defaultAnimation: defaultIdle, animations: [defaultIdle], skins: [],
        });
        portraits.push({ phase: `spine-norm-${fid}`, label: `${fcName || ''}本体立绘`, model: modelId, downloaded: false });
      }
      const tb = String(fc.tachieBundle || ''), ta = String(fc.tachieAsset || '');
      if (tb && ta) {
        portraits.push({
          phase: `png-${fid}`, label: `${fcName || ''}立绘 PNG`,
          file: imageRel('img', tb, ta), u: `${tb}/${ta}`, downloaded: false,
        });
      }
    }

    const cgMap = new Map<string, Row>();
    for (const fc of family) {
      const fid = Number(fc.id);
      for (const ce of ceByCard.get(fid) || []) {
        const pa = String(ce.previewAsset || '').trim();
        const pb = String(ce.previewBundle || '').trim();
        if (!pa || pa.startsWith('_') || !pb) continue;
        const key = pa.toLowerCase();
        if (cgMap.has(key)) continue;
        const title = ja(ce.title).trim() || `${name} CG`;
        cgMap.set(key, { file: imageRel('cg', pb, pa), u: `${pb}/${pa}`, label: title, name: pa, downloaded: false });
      }
      const pe = String(fc.previewEvent_eventName || '').trim();
      if (pe && !pe.startsWith('_') && !cgMap.has(pe.toLowerCase())) {
        cgMap.set(pe.toLowerCase(), {
          file: imageRel('cg', 'eventpreview', pe),
          u: `eventpreview/${pe}|eventpreview2/${pe}`,
          label: `${name} · 回想 CG`,
          name: pe, downloaded: false,
        });
      }
    }

    // Voices: CharLines first, then voice clips discovered in stories from all family cv bundles.
    const voices: Row[] = [];
    const seenVoice = new Set<string>();
    const voiceBundles: string[] = [];
    for (const fc of family) {
      const cv = String(fc.cv || '').trim();
      if (cv && !voiceBundles.includes(cv)) voiceBundles.push(cv);
    }
    const linesRows: Row[] = Array.isArray(charLines) ? charLines : [];
    for (const row of linesRows) {
      const rid = Number(row.id);
      if (!family.some(fc => Number(fc.id) === rid)) continue;
      const clip = String(row.voice || '').trim();
      if (!clip) continue;
      const cardCv = String(cardsById.get(rid)?.cv || voiceBundles[0] || '').trim();
      if (!cardCv) continue;
      const u = `${cardCv}/${clip}`;
      const vk = u.toLowerCase();
      if (seenVoice.has(vk)) continue;
      seenVoice.add(vk);
      const label = (ja(row.lines).trim() || clip).slice(0, 60);
      voices.push({ file: audioRel('voice', cardCv, clip), u, name: clip, label, group: '触摸与战斗语音', downloaded: false });
    }
    for (const vb of voiceBundles) {
      const m = voiceLabelsByBundle.get(vb.toLowerCase());
      if (!m) continue;
      const extras = [...m.values()].sort((a, b) => a.clip.localeCompare(b.clip, 'en', { numeric: true }));
      let added = 0;
      for (const item of extras) {
        if (seenVoice.has(item.u.toLowerCase())) continue;
        seenVoice.add(item.u.toLowerCase());
        voices.push({
          file: audioRel('voice', vb, item.clip), u: item.u, name: item.clip,
          label: item.label, group: '剧情配音', downloaded: false,
        });
        if (++added >= 160) break;
      }
    }

    // Motions from spine_on refs in personal stories (category char / branch / gossip for this character).
    const myStories = storiesIndex.filter(s => s.character === String(cid) && s.category !== 'extra' && s.category !== 'main' && s.category !== 'event');
    const spineSeen = new Map<string, { bundle: string; asset: string; title: string }>();
    for (const ms of myStories) {
      const sd = stories.get(String(ms.file))!;
      for (const ln of sd.lines as CompiledLine[]) {
        if (ln.cmd === 'spine_on' && ln.sp) {
          const k = `${ln.sp.b.toLowerCase()}\n${ln.sp.a.toLowerCase()}`;
          if (!spineSeen.has(k)) spineSeen.set(k, { bundle: ln.sp.b, asset: ln.sp.a, title: String(ms.title || '') });
        }
      }
    }
    const motions = [...spineSeen.values()].map((s, i) => ({
      id: `m${cid}-${i}`, kind: 'spine', character: String(cid), bundle: s.bundle, asset: s.asset,
      file: spineJsonRel(s.bundle, s.asset),
      label: s.title || s.asset, defaultIdle: '1', defaultAnimation: '1', animations: ['1'], skins: [], downloaded: false,
    }));

    const mainVoiceBundle = voiceBundles[0] || '';
    characters.push({
      id: String(cid),
      name,
      titleText: ja(baseCard.title),
      cv: String(info?.voice || ''),
      voiceBundle: mainVoiceBundle,
      icon: iconRel(String(cid)),
      iconKey: String(cid),
      portraits,
      cg: [...cgMap.values()],
      voices,
      motions,
      hasDynamicCg: motions.length > 0,
      storyAvailable: true,
      cgAvailable: cgMap.size > 0,
      voiceAvailable: voices.length > 0 || !!mainVoiceBundle,
      collected: false,
      bio: (info ? ja(info.info) : '').slice(0, 240),
    });
  }

  // Global overview entry collecting main/event/extra stories and all personal branch stories overview.
  const mainStoriesCount = storiesIndex.filter(s => s.character === 'main').length;
  characters.unshift({
    id: 'main',
    name: '全剧情与回想',
    titleText: 'メインストーリー・イベント・全個人回想',
    cv: '',
    voiceBundle: '',
    icon: iconRel('main'),
    iconKey: '1001',
    portraits: [
      {
        phase: 'png-1001', label: '代表角色立绘 PNG',
        file: imageRel('img', String(cardsById.get(1001)?.tachieBundle || 'cardimage0'), String(cardsById.get(1001)?.tachieAsset || '1001')),
        u: `${cardsById.get(1001)?.tachieBundle || 'cardimage0'}/${cardsById.get(1001)?.tachieAsset || '1001'}`,
        downloaded: false,
      },
    ],
    cg: [],
    voices: [],
    motions: [],
    hasDynamicCg: false,
    storyAvailable: true,
    cgAvailable: true,
    voiceAvailable: false,
    collected: false,
    bio: `收录主线、活动、序章与其他公共剧情共 ${mainStoriesCount} 部；每位角色的好感剧情、个人支线与小剧场在对应角色页内查看。`,
  });

  const index: Row = {
    game: 'alliancesages',
    updatedAt: new Date().toISOString(),
    characters,
    images: [],
    audio: [],
    stories: storiesIndex,
    skeletons,
    stats: {
      characters: characters.length - 1,
      stories: storiesIndex.length,
      scripts: scriptsByLower.size,
      coveredScripts: coveredScripts.size,
      version: fl.version,
      updatedAt: new Date().toISOString(),
    },
  };
  const catalogMeta = {
    game: 'alliancesages',
    version: fl.version,
    builtAt: new Date().toISOString(),
    icons,
    voiceLabels,
  };
  progress({ phase: '目录编译完成', stories: storiesIndex.length, characters: characters.length });
  return { version: fl.version, index, catalogMeta, stories, scriptCount: scriptsByLower.size, coveredCount: coveredScripts.size };
}

function mergeLocalFlags(oldIndex: Row | null, next: Row, libraryDir: string): Row {
  if (!oldIndex || !Array.isArray(oldIndex.characters)) return next;
  const oldById = new Map<string, Row>(oldIndex.characters.map((c: Row) => [String(c.id), c]));
  const localExists = (rel?: string) => !!rel && fs.existsSync(path.join(libraryDir, rel));
  for (const ch of next.characters as Row[]) {
    const old = oldById.get(String(ch.id));
    if (!old) continue;
    for (const key of ['portraits', 'cg', 'motions']) {
      if (Array.isArray(ch[key]) && Array.isArray(old[key])) {
        const byKey = new Map<string, Row>();
        for (const item of old[key]) {
          const k = item.u || item.phase || item.id;
          if (k) byKey.set(String(k), item);
        }
        for (const item of ch[key]) {
          const prev = byKey.get(String(item.u || item.phase || item.id));
          if (prev?.downloaded && localExists(item.file || prev.file)) item.downloaded = true;
        }
      }
    }
    if (Array.isArray(old.voices) && Array.isArray(ch.voices)) {
      const downloadedVoices = new Map<string, Row>();
      for (const v of old.voices) if (v.downloaded && localExists(v.file)) downloadedVoices.set(String(v.u || '').toLowerCase(), v);
      const presentU = new Set(ch.voices.map((v: Row) => String(v.u || '').toLowerCase()));
      for (const v of ch.voices) if (downloadedVoices.has(String(v.u).toLowerCase())) v.downloaded = true;
      for (const v of old.voices) {
        if (v.downloaded && localExists(v.file) && !presentU.has(String(v.u || '').toLowerCase())) ch.voices.push(v);
      }
    }
    const hasDownloaded = ['portraits', 'cg', 'motions', 'voices'].some(k => Array.isArray(ch[k]) && ch[k].some((i: Row) => i.downloaded));
    if (old.collected && hasDownloaded) ch.collected = true;
  }
  return next;
}

export async function syncCatalog(root: string, source: Source, options: { force?: boolean; progress?: (patch: Record<string, unknown>) => void } = {}) {
  const built = await buildCatalogData(source, options);
  const libraryDir = path.join(root, 'library');
  const storiesDir = path.join(libraryDir, 'stories');
  fs.mkdirSync(storiesDir, { recursive: true });

  const oldIndex = readJsonFile<Row | null>(path.join(libraryDir, 'index.json'), null);
  const mergedIndex = mergeLocalFlags(oldIndex, built.index, libraryDir);

  const keepFiles = new Set<string>();
  for (const [rel, data] of built.stories) {
    keepFiles.add(path.basename(rel));
    const abs = path.join(libraryDir, rel);
    const text = JSON.stringify(data);
    if (!fs.existsSync(abs) || fs.readFileSync(abs, 'utf8') !== text) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, 'utf8');
    }
  }
  if (fs.existsSync(storiesDir)) {
    for (const fn of fs.readdirSync(storiesDir)) {
      if (fn.endsWith('.json') && !keepFiles.has(fn)) {
        try { fs.unlinkSync(path.join(storiesDir, fn)); } catch { /* ignore */ }
      }
    }
  }

  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), built.catalogMeta);
  writeJsonAtomic(path.join(libraryDir, 'index.json'), mergedIndex);

  // Rebuild in-memory catalog meta cache so icon/voice lookups see fresh data.
  source.catalogCache = built.catalogMeta;
  source.catalogStamp = '';

  return {
    ...built,
    index: mergedIndex,
    summary: {
      characters: (mergedIndex.characters as Row[]).length - 1,
      stories: built.stories.size,
      scripts: built.scriptCount,
      coveredScripts: built.coveredCount,
      version: built.version,
    },
  };
}

export const SEED_FILES_META = 'metadata/catalog.json';

export function buildSeedFilesFromData(catalogMeta: Row, index: Row, stories: Map<string, Row>): Record<string, unknown> {
  const files: Record<string, unknown> = {
    [SEED_FILES_META]: catalogMeta,
    'library/index.json': index,
  };
  for (const [rel, data] of stories) files[`library/${rel}`] = data;
  return files;
}
