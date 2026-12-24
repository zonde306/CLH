import fs from 'node:fs';
import path from 'node:path';
import { collectScriptAssets, voiceSubPath } from './script-utils.ts';
import { localLibraryFile, readCatalog } from './collect.ts';
import { fileExists, readJson, writeJson } from './source.ts';

async function loadSharp(): Promise<any> {
  try {
    const mod: any = await import('sharp');
    return mod.default || mod;
  } catch {
    return null;
  }
}

/** 为已下载的服装集合合成带头像（默认 b/e/r）的立绘图与方形头像。 */
async function buildComposedPortraits(sharp: any, root: string, chara: any, catalogChara: any, existingPortraits: any[]) {
  const composedSlots: any[] = [];
  const faceFocusByRel: Record<string, { cx: number; top: number; span: number }> = {};
  const seenOutfit = new Set<string>();
  for (const outfit of catalogChara.outfits || []) {
    if (seenOutfit.has(outfit.resId)) continue;
    seenOutfit.add(outfit.resId);
    const setDir = localLibraryFile(root, `res/chara/${outfit.resId}`);
    const layout = readJson(path.join(setDir, 'layout.json'), []);
    if (!Array.isArray(layout)) continue;
    const atlasJson = readJson(path.join(setDir, 'atlas.json'), {});
    const frames: any = {};
    for (const f of Array.isArray(atlasJson?.frames) ? atlasJson.frames : []) if (f?.filename) frames[f.filename] = f;
    const bodyItems = layout.filter((it: any) =>
      it && it.type === 'group' && it.key.includes('_body') &&
      fs.existsSync(path.join(setDir, `${it.key.slice(it.key.indexOf('_') + 1)}.png`))
    );

    const browItem = layout.find((x: any) => x && x.key.endsWith('_b'));
    const eyeItem = layout.find((x: any) => x && x.key.endsWith('_e'));
    const lipItem = layout.find((x: any) => x && x.key.endsWith('_r'));

    for (const body of bodyItems.slice(0, 4)) {
      const bodyFile = body.key.slice(body.key.indexOf('_') + 1);
      const rel = `portraits/${chara.id}_${outfit.resId}_${bodyFile}.jpg`;
      const dest = localLibraryFile(root, rel);
      if (!fs.existsSync(dest)) {
        const layers: { input: Buffer; left: number; top: number }[] = [];
        const addBody = async (it: any) => {
          const f = path.join(setDir, `${it.key.slice(it.key.indexOf('_') + 1)}.png`);
          if (!fs.existsSync(f)) return;
          const b = fs.readFileSync(f);
          layers.push({ input: b, left: Math.round(it.x), top: it.y });
        };
        const addSprite = async (suffix: string) => {
          const it = layout.find((x: any) => x && x.type === 'sprite' && x.key.endsWith(suffix));
          const fr = it && frames[it.key];
          const atlasPng = path.join(setDir, 'atlas.png');
          if (!fr || !fs.existsSync(atlasPng)) return;
          const buf = await sharp(atlasPng).extract({ left: fr.frame.x, top: fr.frame.y, width: fr.frame.w, height: fr.frame.h }).png().toBuffer();
          // 引擎 adjustAnchor 设 anchor=(0.5,0) 后执行 layer.x += offsetX(=0.5*w)，抵消后左上角即 layout.x。
          layers.push({ input: buf, left: Math.round(it.x), top: Math.round(it.y) });
        };
        await addBody(body);
        for (const suffix of ['_b', '_e', '_r']) await addSprite(suffix);
        if (!layers.length) continue;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const l of layers) {
          const m = await sharp(l.input).metadata();
          minX = Math.min(minX, l.left); minY = Math.min(minY, l.top);
          maxX = Math.max(maxX, l.left + (m.width || 0)); maxY = Math.max(maxY, l.top + (m.height || 0));
        }
        if (!Number.isFinite(minX)) continue;
        const cw = maxX - minX, ch = maxY - minY;
        const shifted = layers.map(l => ({ input: l.input, left: l.left - minX, top: l.top - minY }));
        try {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
            .composite(shifted)
            .flatten({ background: '#f5f2eb' })
            .jpeg({ quality: 90 })
            .toFile(dest);
        } catch (err: any) {
          console.warn(`[artwhirl_r] 立绘合成失败 ${rel}: ${err?.message || err}`);
          continue;
        }
        const faceFocus = browItem && eyeItem && lipItem ? { cx: (browItem.x + (frames[browItem.key]?.frame.w || 100) / 2 - minX), top: browItem.y - minY, span: (frames[browItem.key]?.frame.w || 120) * 1.6 } : { cx: cw / 2, top: ch * 0.06, span: cw * 0.5 };
        faceFocusByRel[rel] = faceFocus;
      }
      composedSlots.push({
        file: rel,
        phase: `full-${outfit.resId}-${bodyFile}`,
        label: `${outfit.label} · 立绘 ${bodyFile.replace('body', '')}`,
        downloaded: true
      });
    }
  }

  let icon = chara.icon || null;
  if (composedSlots.length && sharp) {
    const iconRel = `icons/${chara.id}.jpg`;
    const iconDest = localLibraryFile(root, iconRel);
    if (!fs.existsSync(iconDest)) {
      try {
        const first = composedSlots[0].file;
        const src = localLibraryFile(root, first);
        const meta = await sharp(src).metadata();
        const mw = meta.width || 800, mh = meta.height || 800;
        const focus = faceFocusByRel[first];
        const side = focus ? Math.min(Math.max(260, Math.round(focus.span)), mh) : Math.min(Math.round(mw * 0.72), mh, 460);
        const left = focus ? Math.max(0, Math.min(mw - side, Math.round(focus.cx - side / 2))) : Math.max(0, Math.min(mw - side, Math.round(mw * 0.52 - side / 2)));
        const top = focus ? Math.max(0, Math.min(mh - side, Math.round(focus.top - side * 0.2))) : 0;
        fs.mkdirSync(path.dirname(iconDest), { recursive: true });
        await sharp(src).extract({ left, top, width: side, height: side }).jpeg({ quality: 86 }).toFile(iconDest);
      } catch (err: any) {
        console.warn(`[artwhirl_r] 头像生成失败 ${chara.id}: ${err?.message || err}`);
      }
    }
    if (fs.existsSync(iconDest)) icon = iconRel;
  }

  return { portraits: [...composedSlots, ...existingPortraits], icon };
}

export async function extractLibrary(root: string, onProgress: (patch: any) => void = () => {}): Promise<any> {
  const catalog = readCatalog(root);
  const sharp = await loadSharp();

  // 媒体统计直接反映实时文件系统（不跨运行缓存，避免下载媒体后命中旧摘要）；
  // 单次运行内用 Map 记忆化 existsSync 加速跨剧本共享背景/语音的查询。
  const resExistsMemo = new Map<string, boolean>();
  const isResFile = (sub: string) => {
    let hit = resExistsMemo.get(sub);
    if (hit === undefined) {
      try { hit = fs.existsSync(localLibraryFile(root, `res/${sub}`)); } catch { hit = false; }
      resExistsMemo.set(sub, hit);
    }
    return hit;
  };

  const libStories: any[] = [];
  const cgByOwner = new Map<string, Map<string, string>>();
  const voicesByOwner = new Map<string, Map<string, { group: string; label: string }>>();

  const totalStories = (catalog.stories || []).length;
  let processed = 0;

  for (const story of catalog.stories || []) {
    const absStory = localLibraryFile(root, story.file);
    const exists = fileExists(absStory);
    let dialogue = 0, voiceTotal = 0, voiceSaved = 0, missingAssets = 0, complete = false;
    let script: any = null;

    if (exists) {
      try { script = JSON.parse(fs.readFileSync(absStory, 'utf8')); } catch { script = null; }
    }

    if (script) {
      const assets = collectScriptAssets(script);
      const voiceSet = new Set<string>((script.voices || []).filter((v: any) => typeof v === 'string' && v));
      voiceTotal = voiceSet.size;
      voiceSaved = 0;
      for (const v of assets.voices) if (isResFile(v)) voiceSaved++;
      dialogue = (script.texts || []).filter((t: any) => typeof t === 'string' && t.trim()).length;
      missingAssets = 0;
      for (const img of assets.images) if (!isResFile(img)) missingAssets++;
      for (const s of assets.sounds) if (!isResFile(s)) missingAssets++;
      for (const v of assets.voices) if (!isResFile(v)) missingAssets++;
      for (const dir of assets.charaAtlases) if (!isResFile(`${dir}/layout.json`)) missingAssets++;
      complete = missingAssets === 0;

      // CG（背景与 H 静态 0.jpg）与角色语音汇总
      const owners = new Set<string>([story.character, ...(story.characters || [])]);
      const cgs = new Set<string>();
      for (const idx of Array.isArray(script.bgs) ? script.bgs : []) {
        const val = script.dic?.[idx];
        if (typeof val !== 'string' || !val) continue;
        if (val.startsWith('bg/') && isResFile(val)) cgs.add(val);
        else if (val.startsWith('chara/') && /\/0\.jpg$/.test(val) && isResFile(val)) cgs.add(val);
        else if (val.startsWith('chara/') && /@\d+\.jpg$/.test(val)) {
          const zero = val.replace(/[^/]+@[0-9]+\.jpg$/, '0.jpg');
          if (isResFile(zero)) cgs.add(zero);
        }
      }
      for (const owner of owners) {
        if (!owner) continue;
        if (!cgByOwner.has(owner)) cgByOwner.set(owner, new Map());
        const map = cgByOwner.get(owner)!;
        for (const sub of cgs) if (!map.has(sub)) map.set(sub, story.title);
      }
      for (const owner of new Set<string>([story.character, ...(story.characters || [])].filter(Boolean))) {
        if (!voicesByOwner.has(owner)) voicesByOwner.set(owner, new Map());
        const vmap = voicesByOwner.get(owner)!;
        for (const v of voiceSet) {
          if (v.startsWith('system/')) continue;
          const sub = voiceSubPath(v);
          const rel = `res/${sub}`;
          if (!isResFile(sub) || vmap.has(rel)) continue;
          const short = v.replace(/\.mp3$/i, '').split('/').pop() || v;
          vmap.set(rel, { group: story.groupLabel || story.categoryLabel || '剧情语音', label: short });
        }
      }
    }

    libStories.push({
      ...story,
      format: 'artwhirl-script',
      downloaded: exists,
      complete,
      dialogue,
      voiceTotal,
      voiceSaved,
      missingAssets
    });

    processed++;
    if (processed % 500 === 0 || processed === totalStories) onProgress({ phase: 'indexing', checked: processed, targets: totalStories });
  }
  const outCharacters: any[] = [];
  for (const chara of catalog.characters || []) {
    const portraits: any[] = [];
    if (chara.kind === 'chara') {
      const cutinRel = `res/chara/${chara.id}/cutin.png`;
      if (isResFile(cutinRel)) portraits.push({ file: cutinRel, phase: 'cutin', label: '战斗立绘' });
      // bodyXX.png 本身不含五官（b/e/r 在图集内），完整立绘由 buildComposedPortraits 合成后提供，避免展示无脸素体。
    }
    const cgMap = cgByOwner.get(chara.id) || new Map<string, string>();
    const cg = [...cgMap.entries()].map(([sub, label], i) => ({ file: `res/${sub}`, label: label || `CG ${i + 1}` }));
    const vmap = voicesByOwner.get(chara.id) || new Map<string, { group: string; label: string }>();
    const voices = [...vmap.entries()].map(([rel, info]) => ({ file: rel, label: info.label, group: info.group }));
    const ownedStories = libStories.filter((s: any) => s.character === chara.id || (s.characters || []).includes(chara.id));

    const icon = portraits[0]?.file || (cg[0]?.file ?? null);
    const item: any = {
      id: chara.id,
      name: chara.name,
      nameJp: chara.name,
      kind: chara.kind || 'chara',
      icon,
      portraits,
      cg,
      voices,
      stories: ownedStories.map((s: any) => s.id),
      collected: portraits.length > 0 || cg.length > 0 || voices.length > 0 || ownedStories.some((s: any) => s.complete),
      storyAvailable: true,
      cgAvailable: true,
      outfits: chara.outfits || [],
      sortKey: chara.kind === 'chara' ? `0_${chara.id}` : `1_${chara.id}`
    };
    if (chara.kind === 'chara' && sharp) {
      const built = await buildComposedPortraits(sharp, root, item, chara, portraits);
      item.portraits = built.portraits;
      item.icon = built.icon || item.icon;
    }
    outCharacters.push(item);
  }

  outCharacters.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const stats = {
    characters: outCharacters.length,
    portraits: outCharacters.reduce((n: number, c: any) => n + c.portraits.length, 0),
    stories: libStories.length,
    downloadedStories: libStories.filter((s: any) => s.downloaded).length,
    cgImages: outCharacters.reduce((n: number, c: any) => n + c.cg.length, 0),
    portraitImages: outCharacters.reduce((n: number, c: any) => n + c.portraits.length, 0)
  };
  const index = {
    version: 1,
    game: 'artwhirl_r',
    generatedAt: new Date().toISOString(),
    characters: outCharacters,
    stories: libStories,
    images: [],
    audio: [],
    skeletons: [],
    stats
  };
  writeJson(path.join(root, 'library/index.json'), index);
  return { ...index, issues: [] };
}
