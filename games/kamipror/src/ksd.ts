import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { KSD_KEY } from './ksd-key.ts';
import { transcodeKtx2ToPng } from './ktx2.ts';

const BUNDLE_VERSION = 2;

export interface DecodedKsd { g: any; bin: Buffer }

export function decodeKsd(raw: Uint8Array): DecodedKsd {
  const dec = Buffer.allocUnsafe(raw.byteLength);
  for (let i = 0; i < raw.byteLength; i++) dec[i] = raw[i] ^ KSD_KEY[i % KSD_KEY.length];
  const c = zlib.gunzipSync(dec);
  if (c.byteLength < 16) throw new Error('KSD 解压后长度异常。');
  const u = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const jStart = u.getUint32(4, true);
  const jLen = u.getUint32(8, true);
  if (jStart < 12 || jStart + jLen > c.byteLength || jLen < 32) throw new Error('KSD JSON 区块偏移无效。');
  const g = JSON.parse(c.subarray(jStart, jStart + jLen).toString('utf8'));
  if (!Array.isArray(g.nodes) || !Array.isArray(g.assets)) throw new Error('KSD JSON 结构无效。');
  return { g, bin: c.subarray(jStart + jLen) };
}

function extractRange(bin: Buffer, entry: { offset?: number; size?: number }): Buffer {
  const off = Number(entry.offset) || 0;
  const size = Number(entry.size) || 0;
  if (off < 0 || size <= 0 || off + size > bin.byteLength) throw new Error(`KSD bin 数据越界：offset=${off} size=${size}`);
  return bin.subarray(off, off + size);
}

function cleanText(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\{\{\s*主人公\s*\}\}/g, '主人公')
    .trim();
}

function cleanName(name: string): string {
  return String(name || '').replace(/[\\"¥[\]]/g, ' ').trim();
}

function writeIfMissing(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) return;
  fs.writeFileSync(file, data);
}

/**
 * Decode a Harem 2.0 KSD file, extract audio OGGs, transcode Spine KTX2 pages to PNG,
 * and compile node chain into a compact self-contained timeline bundle.
 * `bundleDir` is absolute path inside project library, `relPrefix` is library-relative prefix (e.g. media/ksd/abcd).
 */
export async function buildKsdBundle(rawKsd: Uint8Array, bundleDir: string, relPrefix: string): Promise<any> {
  const bundleFile = path.join(bundleDir, 'bundle.json');
  if (fs.existsSync(bundleFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
      if (cached?.version === BUNDLE_VERSION && Array.isArray(cached.steps)) return cached;
    } catch { /* rebuild */ }
  }

  const { g, bin } = decodeKsd(rawKsd);
  const rel = (p: string) => `${relPrefix}/${p}`;

  // 1. Audio assets (type 4 in asset table)
  const audio: Record<string, string> = {};
  for (const asset of g.assets) {
    if (asset?.type !== 4 || !(asset.id >= 0)) continue;
    const bytes = extractRange(bin, asset);
    const p = `audio/${asset.id}.ogg`;
    writeIfMissing(path.join(bundleDir, p), bytes);
    audio[String(asset.id)] = rel(p);
  }

  // 2. Spine assets (type 5 in asset table, referenced by node resourceType === 2)
  const spines: Record<string, { json: string; atlas: string }> = {};
  for (const asset of g.assets) {
    if (asset?.type !== 5 || !(asset.id >= 0) || !Array.isArray(asset.subAssets)) continue;
    const jsonSub = asset.subAssets.find((s: any) => s.type === 2);
    const atlasSub = asset.subAssets.find((s: any) => s.type === 1);
    const texSubs = asset.subAssets.filter((s: any) => s.type === 3);
    if (!jsonSub || !atlasSub || !texSubs.length) continue;
    const jsonRel = `spine/${asset.id}/skeleton.json`;
    const atlasRel = `spine/${asset.id}/skeleton.atlas`;
    writeIfMissing(path.join(bundleDir, jsonRel), extractRange(bin, jsonSub));
    let atlasText = extractRange(bin, atlasSub).toString('utf8');

    // Rewrite each atlas page header line to deterministic page_<i>.png matching texSubs order.
    const lines = atlasText.split(/\r?\n/);
    const pageLineIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed || /^\s/.test(raw)) continue;
      // Page header: non-indented line whose next non-empty line starts with size:
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && lines[j].trim().startsWith('size:')) pageLineIndices.push(i);
    }
    const pageNames: string[] = [];
    for (let p = 0; p < texSubs.length; p++) {
      const pageName = `page_${p}.png`;
      pageNames.push(pageName);
      if (p < pageLineIndices.length) lines[pageLineIndices[p]] = pageName;
      const png = await transcodeKtx2ToPng(extractRange(bin, texSubs[p]));
      writeIfMissing(path.join(bundleDir, `spine/${asset.id}/${pageName}`), png);
    }
    atlasText = lines.join('\n');
    writeIfMissing(path.join(bundleDir, atlasRel), Buffer.from(atlasText, 'utf8'));
    spines[String(asset.id)] = { json: rel(jsonRel), atlas: rel(atlasRel) };
  }

  // 3. Compile node chain
  const byId = new Map<number, any>();
  (function indexNodes(list: any[]) {
    for (const n of list || []) {
      byId.set(n.id, n);
      if (Array.isArray(n.children) && n.children.length) indexNodes(n.children);
    }
  })(g.nodes);

  const valuesById = new Map<number, any>((g.values || []).map((v: any) => [v.id, v]));
  const visualPropsById = new Map<number, any>((g.visualProps || []).map((v: any) => [v.id, v]));
  const charNames = new Map<number, string>((g.characters || []).map((c: any) => [c.id, cleanName(c.name)]));

  const chain: any[] = [];
  const seen = new Set<number>();
  let cur = byId.get(typeof g.root === 'number' ? g.root : Number(g.root?.nodeId ?? g.root)) || g.nodes[0];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    const nextId = cur.edges?.[0]?.targetNode;
    cur = nextId != null && nextId >= 0 ? byId.get(nextId) : undefined;
  }
  // Fallback safety: append any unvisited text nodes in file order.
  for (const n of g.nodes) if (!seen.has(n.id) && n.text) chain.push(n);

  function collectDescendants(node: any): any[] {
    const out: any[] = [];
    const stack = [...(node.children || [])].reverse();
    while (stack.length) {
      const item = stack.pop();
      out.push(item);
      if (Array.isArray(item.children) && item.children.length) {
        for (let i = item.children.length - 1; i >= 0; i--) stack.push(item.children[i]);
      }
    }
    return out;
  }

  const activeSpines = new Map<number, { variableId: number; assetId: number; vpId: number }>();
  const varAnim = new Map<number, { transitionAnimIndex: number; loopAnimIndex: number; transitionLock?: boolean }>();
  const steps: any[] = [];
  let bgm: string | null = null;

  function applyActionNodes(nodes: any[]): { nodeVoice: string | null; otherVoices: string[] } {
    let nodeVoice: string | null = null;
    const otherVoices: string[] = [];
    for (const item of nodes) {
      // SPINE create / set node: node resourceType === 2 -> asset.type === 5
      if (item.resourceType === 2 && item.variableId != null && item.variableId >= 0) {
        let assetId = Number(item.resourceId);
        if (!(assetId >= 0) || !spines[String(assetId)]) {
          const varDef = (g.variables || []).find((v: any) => v.id === item.variableId);
          assetId = Number(varDef?.resourceId);
        }
        if (assetId >= 0 && spines[String(assetId)]) {
          activeSpines.set(item.variableId, {
            variableId: item.variableId,
            assetId,
            vpId: Number(item.visualPropId)
          });
        }
        if (item.valueId > 0) {
          const val = valuesById.get(item.valueId);
          if (val?.type === 5 && val.data) {
            varAnim.set(item.variableId, {
              transitionAnimIndex: Number(val.data.transitionAnimIndex ?? -1),
              loopAnimIndex: Number(val.data.loopAnimIndex ?? -1),
              transitionLock: Boolean(val.data.transitionLock)
            });
          }
        }
      } else if (item.variableId != null && item.variableId >= 0 && item.valueId > 0) {
        // Variable value update (SPINE animation switch, etc.)
        const val = valuesById.get(item.valueId);
        if (val?.type === 5 && val.data && (activeSpines.has(item.variableId) || item.flags === 33554432 || item.resourceId === -1)) {
          varAnim.set(item.variableId, {
            transitionAnimIndex: Number(val.data.transitionAnimIndex ?? -1),
            loopAnimIndex: Number(val.data.loopAnimIndex ?? -1),
            transitionLock: Boolean(val.data.transitionLock)
          });
        }
        if (item.visualPropId > 0 && activeSpines.has(item.variableId)) {
          const sp = activeSpines.get(item.variableId)!;
          sp.vpId = item.visualPropId;
        }
      }
      // AUDIO node: resourceType === 4, layer 1 = BGM, layer 3 = voice
      if (item.resourceType === 4 && item.resourceId >= 0 && audio[String(item.resourceId)]) {
        const relPath = audio[String(item.resourceId)];
        if (Number(item.layer) === 1) bgm = relPath;
        else if (nodeVoice === null) nodeVoice = relPath;
        else otherVoices.push(relPath);
      }
    }
    return { nodeVoice, otherVoices };
  }

  function snapshotSpines() {
    return Array.from(activeSpines.values())
      .filter(sp => spines[String(sp.assetId)])
      .map(sp => ({
        variableId: sp.variableId,
        assetId: sp.assetId,
        vpId: sp.vpId,
        anim: varAnim.get(sp.variableId) || { transitionAnimIndex: -1, loopAnimIndex: 0 }
      }));
  }

  for (const node of chain) {
    const descendants = collectDescendants(node);
    const all = [node, ...descendants];
    const { nodeVoice, otherVoices } = applyActionNodes(all);
    const textNode = node.text ? node : descendants.find(d => d.text) || null;
    const text = cleanText(textNode?.text || '');
    const charId = Number(textNode?.character ?? node.character ?? -1);
    const name = charId >= 0 ? (charNames.get(charId) || '') : '';
    const spinesSnap = snapshotSpines();
    const voice = text ? (nodeVoice || (otherVoices.length ? otherVoices[0] : null)) : (nodeVoice || null);

    if (!text) {
      // Pure action beat: apply to state and fold into next dialogue frame. If trailing pose/bgm change, keep for end.
      continue;
    }
    steps.push({ name, text, voice, bgm, spines: spinesSnap });
  }
  // Flush trailing visual state change after last line if different.
  const finalSig = JSON.stringify({ bgm, spinesSnap: snapshotSpines().map(s => [s.variableId, s.assetId, s.vpId, s.anim]) });
  if (steps.length) {
    const lastSig = JSON.stringify({ bgm: steps[steps.length - 1].bgm, spinesSnap: steps[steps.length - 1].spines.map((s: any) => [s.variableId, s.assetId, s.vpId, s.anim]) });
    if (finalSig !== lastSig) steps.push({ name: '', text: '', voice: null, bgm, spines: snapshotSpines(), end: true });
  }

  // Collect used visualProps into a compact map (player looks up by vpId).
  interface VisualProp {
    id?: number;
    position: number[];
    scale?: number[];
    color?: number[];
    anchor?: number[];
    rotation?: number;
    zIndex?: number;
    isVisible?: boolean;
  }
  const visualProps: Record<string, VisualProp> = {};
  for (const step of steps) {
    for (const sp of step.spines) {
      if (sp.vpId > 0 && visualPropsById.has(sp.vpId) && !visualProps[String(sp.vpId)]) {
        visualProps[String(sp.vpId)] = visualPropsById.get(sp.vpId);
      }
    }
  }

  const bundle = {
    version: BUNDLE_VERSION,
    kind: 'ksd',
    audio,
    spines,
    visualProps,
    steps
  };
  fs.mkdirSync(path.dirname(bundleFile), { recursive: true });
  fs.writeFileSync(bundleFile, JSON.stringify(bundle));
  return bundle;
}
