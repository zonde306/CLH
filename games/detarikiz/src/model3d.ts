import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { md5Hex, type CostumeSpec, type TextureInfo, type Source } from './source.ts';
import { MORPH_NAMES } from './constants.ts';

const require2 = createRequire(path.join(process.cwd(), 'package.json'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const uar: any = require2('unity-asset-reader');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const animPkg: any = require2('unity-asset-reader-animation');

interface GltfAccessor { bufferView?: number; byteOffset?: number; componentType?: number; count?: number; type?: string; min?: number[]; max?: number[]; [k: string]: unknown }
interface GltfBufferView { buffer?: number; byteOffset?: number; byteLength?: number; byteStride?: number; [k: string]: unknown }
interface GltfPrimitive { attributes: Record<string, number>; indices?: number; material?: number; targets?: Array<Record<string, number>> }
interface GltfMesh { name?: string; primitives: GltfPrimitive[]; weights?: number[]; extras?: { targetNames?: string[]; [k: string]: unknown } }
interface GltfNode { name?: string; children?: number[]; mesh?: number; skin?: number; translation?: number[]; rotation?: number[]; scale?: number[]; matrix?: number[]; weights?: number[]; [k: string]: unknown }
interface GltfSkin { joints: number[]; inverseBindMatrices?: number; skeleton?: number }
interface GltfMaterial { name?: string; pbrMetallicRoughness?: Record<string, unknown>; alphaMode?: string; doubleSided?: boolean; extensions?: Record<string, unknown> }
interface GltfJson {
  asset?: { version: string };
  scene?: number;
  scenes?: Array<{ nodes?: number[]; name?: string }>;
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  skins?: GltfSkin[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  buffers?: Array<{ byteLength: number }>;
  materials?: GltfMaterial[];
  textures?: Array<{ source?: number; sampler?: number }>;
  images?: Array<{ bufferView?: number; mimeType?: string; name?: string }>;
  samplers?: Array<Record<string, number>>;
  extensionsUsed?: string[];
  animations?: Array<{ name?: string; channels: Array<{ sampler: number; target: { node?: number; path: string } }>; samplers: Array<{ input: number; output: number; interpolation?: string }> }>;
}

interface MatInfo {
  name: string;
  texPathId: string;
  alphaMode: 'BLEND' | 'OPAQUE';
  texHint?: string;
}

interface ParsedGlb { json: GltfJson; bin: Buffer }

interface NodeRenderInfo {
  name: string;
  active: boolean;
  mats: Array<MatInfo | null>;
  weights?: number[];
}

interface PartInput {
  kind: 'body' | 'face' | 'hair' | 'model' | 'acc';
  glb: ParsedGlb;
  rootNodeIdx: number;
  materialsByMesh: Record<string, MatInfo[]>;
  blendWeightsByMesh: Record<string, number[]>;
  materialsByNode?: Record<number, NodeRenderInfo>;
  dropLightMaterials?: boolean;
  preferredSkinTexPathId?: string;
  textures: TextureInfo[];
  texBundleTag: string;
  parentBone?: string;
  localPos?: number[];
  localEuler?: number[];
  localScale?: number[];
}

export function parseGlb(buf: Buffer): ParsedGlb {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error('不是有效的 GLB 数据');
  const jl = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jl).toString('utf8')) as GltfJson;
  const chunkOffset = 20 + jl;
  let bin: Buffer = Buffer.alloc(0);
  if (chunkOffset + 8 <= buf.length) {
    const bl = buf.readUInt32LE(chunkOffset);
    bin = Buffer.from(buf.subarray(chunkOffset + 8, chunkOffset + 8 + bl));
  }
  return { json, bin };
}

function writeGlb(json: GltfJson, bin: Buffer): Buffer {
  // Strip unused references safely
  json.buffers = [{ byteLength: bin.length }];
  delete (json as Record<string, unknown>).bufferViewsNeed; // no-op
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const padJ = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(padJ, 0x20)]);
  const padB = (4 - (bin.length % 4)) % 4;
  const binPadded = padB ? Buffer.concat([bin, Buffer.alloc(padB)]) : bin;
  const total = 12 + 8 + jsonPadded.length + 8 + binPadded.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonPadded.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonPadded.copy(out, 20);
  const binHdr = 20 + jsonPadded.length;
  out.writeUInt32LE(binPadded.length, binHdr);
  out.writeUInt32LE(0x004e4942, binHdr + 4);
  binPadded.copy(out, binHdr + 8);
  return out;
}

type Mat4 = number[];
type Quat = [number, number, number, number];

function mat4FromTrs(t: number[], q: Quat, s: number[]): Mat4 {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

function mat4Invert(a: Mat4): Mat4 {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = a;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  det = 1.0 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * det,
    (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det,
    (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det,
    (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det,
    (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det,
    (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det,
    (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det,
    (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det,
    (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ];
}

function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function axisQuat(axis: 0 | 1 | 2, deg: number): Quat {
  const r = (deg * Math.PI) / 360;
  const s = Math.sin(r), c = Math.cos(r);
  if (axis === 0) return [s, 0, 0, c];
  if (axis === 1) return [0, s, 0, c];
  return [0, 0, s, c];
}

/** glTF rotation (x,y,z,w) equivalent of Three Euler(x, y, z, 'YXZ') */
function eulerGltfQuat(exDeg: number, eyDeg: number, ezDeg: number): Quat {
  return quatMul(quatMul(axisQuat(1, eyDeg), axisQuat(0, exDeg)), axisQuat(2, ezDeg));
}

function nodeLocalMat(n: GltfNode): Mat4 {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix as Mat4;
  return mat4FromTrs(n.translation || [0, 0, 0], (n.rotation as Quat) || [0, 0, 0, 1], n.scale || [1, 1, 1]);
}

function computeWorldMatrices(json: GltfJson): Map<number, Mat4> {
  const nodes = json.nodes || [];
  const world = new Map<number, Mat4>();
  const roots = json.scenes?.[json.scene ?? 0]?.nodes || nodes.map((_n, i) => i).filter(i => !nodes.some(n => (n.children || []).includes(i)));
  const walk = (idx: number, parentM: Mat4) => {
    if (idx < 0 || idx >= nodes.length) return;
    const m = mat4Mul(parentM, nodeLocalMat(nodes[idx]));
    world.set(idx, m);
    for (const c of nodes[idx].children || []) walk(c, m);
  };
  const ident = mat4FromTrs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  for (const r of roots) walk(r, ident);
  for (let i = 0; i < nodes.length; i++) if (!world.has(i)) world.set(i, nodeLocalMat(nodes[i]));
  return world;
}

function findNodeInSubtree(nodes: GltfNode[], rootIdx: number, name: string): number {
  const stack = [rootIdx];
  while (stack.length) {
    const i = stack.pop()!;
    if (nodes[i]?.name === name) return i;
    for (const c of nodes[i]?.children || []) stack.push(c);
  }
  return -1;
}

function csvNums(s: string | undefined, def: number[], scale = 1): number[] {
  if (!s) return def;
  const parts = String(s).split(',').map(v => Number(v.trim())).filter(v => Number.isFinite(v));
  return parts.length === def.length ? parts.map(v => v * scale) : def;
}

/** Walk prefab hierarchy in the exact same pre-order as sceneToGltf so materials map by node index, never by colliding names. */
function collectNodeRenderOrder(env: any, rootReader: any): NodeRenderInfo[] {
  const resolveObj = (ptr: any, from: any): { obj: any; reader: any } | null => {
    if (!ptr || ptr.m_PathID === undefined || String(ptr.m_PathID) === '0') return null;
    try {
      const r = env.resolve(ptr, from);
      if (r && r.status === 'found' && r.object) return { obj: r.object, reader: r.object };
    } catch { /* ignore */ }
    return null;
  };

  const matInfo = (mp: any, from: any): MatInfo | null => {
    const resolved = mp ? resolveObj(mp, from) : null;
    if (!resolved) return null;
    try {
      const rm = uar.readMaterial(resolved.obj);
      const texEnvs = rm.m_SavedProperties?.m_TexEnvs || [];
      const findIn = (key: string) => {
        for (const pair of texEnvs) {
          if (pair[0] === key && pair[1]?.m_Texture?.m_PathID && String(pair[1].m_Texture.m_PathID) !== '0') return String(pair[1].m_Texture.m_PathID);
        }
        return '';
      };
      const texPid = findIn('_MainTex') || findIn('_BaseMap');
      let mode = 0;
      for (const f of rm.m_SavedProperties?.m_Floats || []) {
        if (f[0] === '_Mode' || f[0] === '_Surface') mode = Number(f[1]) || 0;
      }
      const mName = String(rm.m_Name || '');
      return {
        name: mName,
        texPathId: texPid,
        alphaMode: mode === 3 || /eyeL|eyeR|brow|faceOther|highlight|tongue|ase/i.test(mName) ? 'BLEND' : 'OPAQUE',
      };
    } catch { return null; }
  };

  const out: NodeRenderInfo[] = [];
  const visitGo = (goObj: any, parentActive: boolean, depth: number, seen: Set<string>) => {
    if (!goObj || depth > 45) return;
    const id = String(goObj.m_PathID ?? '');
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    let go: any;
    try { go = uar.readGameObject(goObj); } catch { return; }
    const selfActive = go.m_IsActive !== false && go.m_IsActive !== 0;
    const active = parentActive && selfActive;
    let trObj: any = null;
    const mats: Array<MatInfo | null> = [];
    let weights: number[] | undefined;
    let rendererEnabled = true;
    for (const ce of go.m_Component || []) {
      const cRes = resolveObj(ce?.component || ce, goObj);
      if (!cRes) continue;
      const t = cRes.reader.type ?? cRes.obj.type;
      if (t === 4 || t === 224) { trObj = cRes.reader; continue; }
      if (t === 137 || t === 23) {
        try {
          const rr = t === 137 ? uar.readSkinnedMeshRenderer(cRes.reader) : uar.readMeshRenderer(cRes.reader);
          if (rr.m_Enabled === false || rr.m_Enabled === 0) rendererEnabled = false;
          if (!mats.length) {
            for (const mp of rr.m_Materials || []) mats.push(matInfo(mp, cRes.reader));
            const bw = rr.m_BlendShapeWeights;
            if (Array.isArray(bw) && bw.length) weights = bw.map((w: number) => Math.min(1, Math.max(0, (Number(w) || 0) / 100)));
          }
        } catch { /* ignore */ }
      }
    }
    out.push({ name: String(go.m_Name || ''), active: active && rendererEnabled, mats, weights });
    if (trObj) {
      let tt: any;
      try { tt = uar.readTransform(trObj); } catch { tt = null; }
      for (const chP of tt?.m_Children || []) {
        const chRes = resolveObj(chP, trObj);
        if (chRes) {
          try {
            const ctt = uar.readTransform(chRes.reader);
            const goRes = resolveObj(ctt.m_GameObject, chRes.reader);
            if (goRes) visitGo(goRes.obj, active, depth + 1, seen);
          } catch { /* ignore */ }
        }
      }
    }
  };

  let rootGoObj = rootReader;
  try { if (rootReader && rootReader.m_GameObject) rootGoObj = resolveObj(rootReader.m_GameObject, rootReader)?.obj || rootReader; } catch { /* ignore */ }
  visitGo(rootGoObj, true, 0, new Set());
  return out;
}

function findPrefabRoot(env: any, names: string[], allowFallback = true): any | null {
  const roots = uar.sceneRoots(env) || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all: any[] = [...roots];
  // Also include other prefab roots not in sceneRoots (e.g. multiple prefabs in one bundle)
  try {
    for (const g of env.assets('GameObject')) {
      const n = uar.readGameObject(g.reader)?.m_Name || getObjName(g.reader);
      if (typeof n === 'string' && n.startsWith('@')) all.push(g.reader);
    }
  } catch { /* ignore */ }

  for (const want of names) {
    for (const r of all) {
      const nm = objName(r);
      if (nm === want) return r;
    }
  }
  for (const want of names) {
    for (const r of all) {
      const nm = objName(r);
      if (nm && want && nm.startsWith(want)) return r;
    }
  }
  return allowFallback ? (roots[0] || all[0] || null) : null;
}

function getObjName(obj: unknown): string {
  try { return String(uar.readTypeTree(obj).m_Name || ''); } catch { return ''; }
}
function objName(obj: unknown): string {
  try {
    const n = uar.readGameObject(obj)?.m_Name;
    if (n) return String(n);
  } catch { /* ignore */ }
  return getObjName(obj);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadUarEnv(filePath: string): any {
  const data = new Uint8Array(fs.readFileSync(filePath));
  return uar.load([{ name: path.basename(filePath), data }]);
}

export function runSceneToGltf(bundleFile: string, rootCandidates: string[], opts: { prefabName?: string; clips?: unknown[]; filterMeshes?: (meshName: string) => boolean; strictRoot?: boolean } = {}): { partGlb: ParsedGlb; materialsByMesh: Record<string, MatInfo[]>; blendWeightsByMesh: Record<string, number[]>; materialsByNode: Record<number, NodeRenderInfo>; rootNodeIdx: number; rootName: string } {
  const env = loadUarEnv(bundleFile);
  const rootReader = findPrefabRoot(env, rootCandidates, !opts.strictRoot);
  if (!rootReader) throw new Error(`未找到 prefab 根：${rootCandidates.join(', ')}`);
  const rootName = objName(rootReader);
  const options: { clips?: unknown[] } = {};
  if (opts.clips && opts.clips.length) options.clips = opts.clips;
  const raw = animPkg.sceneToGltf(env, rootReader, options);
  let bytes: Buffer;
  if (Buffer.isBuffer(raw)) bytes = raw;
  else if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  else bytes = Buffer.from(Uint8Array.from(Object.values(raw as Record<string, number>)));
  const partGlb = parseGlb(bytes);
  const order = collectNodeRenderOrder(env, rootReader);

  // Filter unwanted overlay meshes (heart/tear/colour variants) without removing nodes (bone indices stay intact).
  const oldMeshes = partGlb.json.meshes || [];
  const oldToNewMeshIdx = new Map<number, number>();
  const newMeshes: GltfMesh[] = [];
  for (const [mi, m] of oldMeshes.entries()) {
    if (opts.filterMeshes && !opts.filterMeshes(m.name || '')) continue;
    oldToNewMeshIdx.set(mi, newMeshes.length);
    newMeshes.push(m);
  }
  partGlb.json.meshes = newMeshes;
  for (const n of partGlb.json.nodes || []) {
    if (n.mesh !== undefined && oldToNewMeshIdx.has(n.mesh)) n.mesh = oldToNewMeshIdx.get(n.mesh);
    else delete n.mesh;
  }
  const hasParent = new Set<number>();
  for (const n of partGlb.json.nodes || []) for (const c of n.children || []) hasParent.add(c);
  const sceneNodes = (partGlb.json.scenes && partGlb.json.scenes[0]?.nodes) || [];
  const allTop = (partGlb.json.nodes || []).map((_n, i) => i).filter(i => !hasParent.has(i));
  const actualRoot = (sceneNodes.find(i => !hasParent.has(i)) ?? allTop[0] ?? sceneNodes[0] ?? 0) as number;

  // Pre-order glTF nodes starting at root and pair with Unity pre-order order list.
  const gltfPre: number[] = [];
  const stack = [actualRoot];
  const visited = new Set<number>();
  while (stack.length) {
    const i = stack.pop()!;
    if (visited.has(i)) continue;
    visited.add(i);
    gltfPre.push(i);
    const ch = partGlb.json.nodes?.[i]?.children || [];
    for (let k = ch.length - 1; k >= 0; k--) stack.push(ch[k]);
  }
  const materialsByNode: Record<number, NodeRenderInfo> = {};
  const materialsByMesh: Record<string, MatInfo[]> = {};
  const weightsByMesh: Record<string, number[]> = {};
  let cursor = 0;
  for (const ni of gltfPre) {
    const nm = partGlb.json.nodes?.[ni]?.name || '';
    let oi = cursor;
    if (order[oi] && nm && order[oi].name !== nm) {
      const found = order.findIndex((o, idx) => idx >= cursor && o.name === nm);
      if (found >= 0) oi = found;
    }
    const info = order[oi];
    if (info) {
      cursor = oi + 1;
      materialsByNode[ni] = info;
      const mn = partGlb.json.meshes?.[partGlb.json.nodes?.[ni]?.mesh ?? -1]?.name;
      if (mn && info.mats.some(Boolean)) {
        const plainMats = info.mats.map(m => m || { name: '', texPathId: '', alphaMode: 'OPAQUE' as const });
        if (!materialsByMesh[mn]) materialsByMesh[mn] = plainMats;
      }
      if (mn && info.weights && !weightsByMesh[mn]) weightsByMesh[mn] = info.weights;
    }
  }
  return { partGlb, materialsByMesh, blendWeightsByMesh: weightsByMesh, materialsByNode, rootNodeIdx: actualRoot, rootName };
}

function mergeParts(parts: PartInput[], opts: { includeRootInScene?: (p: PartInput) => boolean } = {}): Buffer {
  const nodes: GltfNode[] = [];
  const meshes: GltfMesh[] = [];
  const skins: GltfSkin[] = [];
  const accessors: GltfAccessor[] = [];
  const bufferViews: GltfBufferView[] = [];
  const materials: GltfMaterial[] = [];
  const textures: Array<{ source?: number; sampler?: number }> = [];
  const images: Array<{ bufferView?: number; mimeType?: string; name?: string }> = [];
  const chunks: Buffer[] = [];
  let binLen = 0;

  const appendToBin = (b: Buffer): number => {
    const pad = (4 - (binLen % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); binLen += pad; }
    const off = binLen;
    chunks.push(b);
    binLen += b.length;
    return off;
  };
  void opts;

  // Pre-build materials per part into master materials array on demand per part-mesh use
  const matIndexMap = new Map<string, number>();
  const imageCache = new Map<string, number>();
  const getTextureIndex = (part: PartInput, mat: MatInfo): number | undefined => {
    let tex: TextureInfo | undefined;
    if (part.preferredSkinTexPathId && /^unique3$/i.test(mat.name)) {
      tex = part.textures.find(t => t.pathId === part.preferredSkinTexPathId);
    }
    if (!tex && mat.texPathId) tex = part.textures.find(t => t.pathId === mat.texPathId);
    // Only name-based fallbacks within the part's own texture set, never cross-part or pants/mozaik grabs.
    if (!tex && part.kind === 'face' && /eyeL/i.test(mat.name)) tex = part.textures.find(t => /eyeL/i.test(t.name));
    if (!tex && part.kind === 'face' && /eyeR/i.test(mat.name)) tex = part.textures.find(t => /eyeR/i.test(t.name));
    if (!tex && part.kind === 'face' && /highlight/i.test(mat.name)) tex = part.textures.find(t => /eyeHighlight/i.test(t.name));
    if (!tex && part.kind === 'face' && /hair/i.test(mat.name)) tex = part.textures.find(t => /^hair/i.test(t.name) && !/rim|acc/i.test(t.name));
    if (!tex && part.kind === 'face' && /face|brow|mouth/i.test(mat.name)) tex = part.textures.find(t => /^face\d|^face_/i.test(t.name));
    if (!tex && part.kind === 'hair') tex = part.textures.find(t => /^hair/i.test(t.name) && !/rim|acc/i.test(t.name));
    if (!tex && (part.kind === 'body' || part.kind === 'acc' || part.kind === 'model')) {
      // For body/acc/model: only fallback when material explicitly declares a main texture or part has tagged bundle textures;
      // prefer texture named like material or bundle tag match (excluding rim/black/pants/mozaik).
      tex = part.textures.find(t => t.bundleTag === part.texBundleTag && !/rim|black|pants|mozaik|shadow|occlusion|kokan/i.test(t.name));
    }
    if (!tex) return undefined;
    if (imageCache.has(tex.file)) return imageCache.get(tex.file)!;
    const buf = fs.readFileSync(tex.file);
    const off = appendToBin(buf);
    bufferViews.push({ buffer: 0, byteOffset: off, byteLength: buf.length });
    images.push({ bufferView: bufferViews.length - 1, mimeType: 'image/png', name: tex.name });
    textures.push({ sampler: 0, source: images.length - 1 });
    const idx = textures.length - 1;
    imageCache.set(tex.file, idx);
    return idx;
  };

  const resolveMaterial = (part: PartInput, mat: MatInfo | null | undefined): number | undefined => {
    if (!mat) return undefined;
    const texIdx = getTextureIndex(part, mat);
    const key = `${part.kind}|${part.texBundleTag}|${mat.name}|${mat.texPathId}|${mat.alphaMode}|${texIdx ?? -1}`;
    if (matIndexMap.has(key)) return matIndexMap.get(key)!;
    const out: GltfMaterial = {
      name: mat.name || undefined,
      alphaMode: mat.alphaMode,
      doubleSided: true,
      pbrMetallicRoughness: texIdx === undefined
        ? { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }
        : { baseColorTexture: { index: texIdx }, metallicFactor: 0, roughnessFactor: 1 },
      extensions: { KHR_materials_unlit: {} },
    };
    materials.push(out);
    const idx = materials.length - 1;
    matIndexMap.set(key, idx);
    return idx;
  };

  interface BuiltPart { input: PartInput; mappedRoot: number; mappedNodes: number[]; bodyLocalRelRoot?: boolean }
  const built: BuiltPart[] = [];
  const sceneRootNodes: number[] = [];

  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi];
    const { json, bin } = part.glb;
    const srcNodes = json.nodes || [];
    const srcMeshes = json.meshes || [];
    const srcSkins = json.skins || [];
    const srcAccessors = json.accessors || [];
    const srcBufferViews = json.bufferViews || [];

    const baseOffset = appendToBin(bin);
    const bvMap = new Map<number, number>();
    for (const [i, bv] of srcBufferViews.entries()) {
      const c: GltfBufferView = { ...bv, buffer: 0, byteOffset: (bv.byteOffset || 0) + baseOffset };
      bufferViews.push(c);
      bvMap.set(i, bufferViews.length - 1);
    }
    const accMap = new Map<number, number>();
    for (const [i, a] of srcAccessors.entries()) {
      const c: GltfAccessor = { ...a };
      if (a.bufferView !== undefined) c.bufferView = bvMap.get(a.bufferView);
      accessors.push(c);
      accMap.set(i, accessors.length - 1);
    }
    const mapAcc = (idx: number) => accMap.get(idx) ?? 0;

    const nodeMap = new Map<number, number>();
    // Build node-specific meshes using exact per-node renderer materials (glTF meshes are shared by index, so clone per unique material plan).
    const nodeMeshMap = new Map<number, number>();
    const meshCache = new Map<string, number>();
    for (const [ni, _n] of srcNodes.entries()) {
      nodeMap.set(ni, nodes.length);
      nodes.push({ ..._n, children: [], mesh: undefined, skin: undefined });
    }
    for (const [ni, n] of srcNodes.entries()) {
      const nr = part.materialsByNode?.[ni];
      if ((nr && !nr.active) || n.mesh === undefined) continue; // keep transform node, omit renderer mesh
      const m = srcMeshes[n.mesh];
      if (!m) continue;
      if (part.kind === 'body' && /^(ase|hokuro|mozaik)$/i.test(n.name || m.name || '')) continue;
      const plan: Array<{ pri: number; mi: number | undefined }> = [];
      const fallbackMats = nr ? nr.mats : (part.materialsByMesh[m.name || ''] || []);
      for (const pri of m.primitives.keys()) {
        let mat: MatInfo | null | undefined;
        if (fallbackMats.length) mat = fallbackMats[pri] === undefined ? fallbackMats[Math.min(pri, fallbackMats.length - 1)] : fallbackMats[pri];
        if (mat && /mozaik/i.test(mat.name)) continue; // never draw mosaic overlay meshes
        if (mat && part.dropLightMaterials && /^m_light/i.test(mat.name)) continue; // room additive light glow quads
        const matIdx = resolveMaterial(part, mat);
        plan.push({ pri, mi: matIdx });
      }
      if (!plan.length) continue;
      const sig = `${n.mesh}|${plan.map(p => `${p.pri}:${p.mi ?? -1}`).join(',')}`;
      let meshIdx = meshCache.get(sig);
      if (meshIdx === undefined) {
        const nm: GltfMesh = {
          name: m.name,
          primitives: plan.map(({ pri, mi }) => {
            const p = m.primitives[pri];
            const cp: GltfPrimitive = {
              ...p,
              attributes: Object.fromEntries(Object.entries(p.attributes || {}).map(([k, v]) => [k, mapAcc(v)])),
            };
            if (p.indices !== undefined) cp.indices = mapAcc(p.indices);
            if (p.targets) cp.targets = p.targets.map(tg => Object.fromEntries(Object.entries(tg).map(([k, v]) => [k, mapAcc(v)])));
            if (mi === undefined) delete cp.material;
            else cp.material = mi;
            return cp;
          }),
        };
        const nw = part.blendWeightsByMesh[m.name || ''] || nr?.weights;
        if (nw && nw.length === (m.primitives[0]?.targets?.length || 0)) nm.weights = nw;
        if (part.kind === 'face' && (m.primitives[0]?.targets?.length || 0) === MORPH_NAMES.length) {
          nm.extras = { ...(nm.extras || {}), targetNames: MORPH_NAMES };
          if (!nm.weights || nm.weights.length !== MORPH_NAMES.length) nm.weights = new Array(MORPH_NAMES.length).fill(0);
        }
        meshes.push(nm);
        meshIdx = meshes.length - 1;
        meshCache.set(sig, meshIdx);
      }
      nodeMeshMap.set(ni, meshIdx);
    }
    for (const [ni] of srcNodes.entries()) {
      const dst = nodes[nodeMap.get(ni)!];
      if (nodeMeshMap.has(ni)) dst.mesh = nodeMeshMap.get(ni);
      else delete dst.mesh;
    }
    // Normalize children/indices after all nodes exist
    for (const [ni, n] of srcNodes.entries()) {
      const dst = nodes[nodeMap.get(ni)!];
      if (n.children && n.children.length) dst.children = n.children.map(c => nodeMap.get(c)!).filter((v): v is number => v !== undefined);
      else delete dst.children;
    }

    const skinMap = new Map<number, number>();
    for (const [si, sk] of srcSkins.entries()) {
      const ns: GltfSkin = { ...sk, joints: sk.joints.map(j => nodeMap.get(j) ?? 0) };
      if (sk.inverseBindMatrices !== undefined) ns.inverseBindMatrices = mapAcc(sk.inverseBindMatrices);
      skinMap.set(si, skins.length);
      skins.push(ns);
    }
    for (const [ni, n] of srcNodes.entries()) {
      if (n.skin !== undefined && skinMap.has(n.skin)) nodes[nodeMap.get(ni)!].skin = skinMap.get(n.skin);
    }

    const mappedRoot = nodeMap.get(part.rootNodeIdx) ?? (nodes.length - 1);
    const mappedNodes = srcNodes.map((_, i) => nodeMap.get(i)!);
    built.push({ input: part, mappedRoot, mappedNodes });
    if (part.kind === 'body' || part.kind === 'model') sceneRootNodes.push(mappedRoot);
  }

  // Graft face/hair roots under body's Head bone preserving bind-pose world transforms
  const body = built.find(b => b.input.kind === 'body' || b.input.kind === 'model');
  const headNodeIdx = body ? findNodeInSubtree(nodes, body.mappedRoot, 'Head') : -1;
  if (headNodeIdx >= 0) {
    const worldBefore = computeWorldMatrices({ nodes, scenes: [{ nodes: sceneRootNodes }], scene: 0 });
    const headWorld = worldBefore.get(headNodeIdx) || mat4FromTrs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const invHead = mat4Invert(headWorld);
    for (const b of built) {
      if (b.input.kind === 'face' || b.input.kind === 'hair') {
        const rn = nodes[b.mappedRoot];
        delete rn.translation; delete rn.rotation; delete rn.scale;
        rn.matrix = invHead;
        nodes[headNodeIdx].children = nodes[headNodeIdx].children || [];
        if (!nodes[headNodeIdx].children!.includes(b.mappedRoot)) nodes[headNodeIdx].children!.push(b.mappedRoot);
      }
    }
  }

  // Attach accessories under requested bone with local transform
  for (const b of built) {
    if (b.input.kind !== 'acc') continue;
    const parentName = b.input.parentBone || 'Head';
    let targetBone = -1;
    if (body) {
      targetBone = findNodeInSubtree(nodes, body.mappedRoot, parentName);
      if (targetBone < 0) targetBone = headNodeIdx;
      if (targetBone < 0) targetBone = body.mappedRoot;
    }
    const rn = nodes[b.mappedRoot];
    delete rn.matrix;
    rn.translation = b.input.localPos || [0, 0, 0];
    rn.rotation = eulerGltfQuat(...((b.input.localEuler || [0, 0, 0]) as [number, number, number]));
    rn.scale = b.input.localScale || [1, 1, 1];
    if (targetBone >= 0) {
      nodes[targetBone].children = nodes[targetBone].children || [];
      if (!nodes[targetBone].children!.includes(b.mappedRoot)) nodes[targetBone].children!.push(b.mappedRoot);
    } else {
      sceneRootNodes.push(b.mappedRoot);
    }
  }

  const outBin = Buffer.concat(chunks);
  const outJson: GltfJson = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: sceneRootNodes }],
    nodes,
    meshes,
    skins,
    accessors,
    bufferViews,
    materials,
    textures,
    images,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    extensionsUsed: ['KHR_materials_unlit'],
  };
  return writeGlb(outJson, outBin);
}

function itemParent(p: string): string {
  const clean = String(p || 'Head').trim();
  return clean || 'Head';
}

export class ModelBuilder {
  root: string;
  source: Source;
  private modelCacheDir: string;
  private motionCacheDir: string;
  private stdRefBodyFile: string | null = null;
  private blueBodyFile: string | null = null;

  constructor(root: string, source: Source) {
    this.root = root;
    this.source = source;
    this.modelCacheDir = path.join(root, 'cache', 'models');
    this.motionCacheDir = path.join(root, 'cache', 'motions');
    fs.mkdirSync(this.modelCacheDir, { recursive: true });
    fs.mkdirSync(this.motionCacheDir, { recursive: true });
  }

  private cacheRead(key: string, ext: string): string | null {
    const f = path.join(this.modelCacheDir, `${key}${ext}`);
    if (fs.existsSync(f) && fs.statSync(f).size > 64) return f;
    return null;
  }

  async buildCharacterGlb(cosKey: string, charId?: number, defaultCostumeKey?: string, specOverride?: CostumeSpec): Promise<Buffer> {
    const key = md5Hex(`v7|char|${cosKey}|${charId || 0}|${specOverride ? JSON.stringify(specOverride) : ''}`);
    const existing = this.cacheRead(key, '.glb');
    if (existing) return fs.readFileSync(existing);
    const spec = specOverride
      || (await this.source.fetchCset(cosKey))
      || (defaultCostumeKey ? await this.source.fetchCset(defaultCostumeKey) : null);
    if (!spec || !spec.body) throw new Error(`服装数据不存在：${cosKey}`);
    const rawBody = String(spec.body || 'body140_0_0');
    const bodyLogical = rawBody.includes('_') ? rawBody : `${rawBody}_0_0`;
    const bodyPrefab = String((spec as Record<string, unknown>).bodyPrefab || spec.body || rawBody).replace(/^@/, '');
    const faceStr = String(spec.face || '1').replace(/^face/i, '');
    const hairStr = String(spec.hair || faceStr).replace(/^hair/i, '');
    const faceBundleRaw = String((spec as Record<string, unknown>).faceBundle || '');
    let headLogical = `Chara/Parts/Head/head${faceStr}`;
    if (faceBundleRaw) headLogical = faceBundleRaw.includes('/') ? faceBundleRaw.replace(/^\/+/, '') : `Chara/Parts/Head/${faceBundleRaw}`;
    const facePrefab = String((spec as Record<string, unknown>).facePrefab || '').replace(/^@/, '');
    const hairPrefab = String((spec as Record<string, unknown>).hairPrefab || '').replace(/^@/, '');

    // Download required bundles in parallel
    const bodyFileP = this.source.getBundleByLogical(`Chara/Parts/Body/${bodyLogical}`).catch(async () => {
      const alt = `${rawBody.replace(/_0$/, '')}_1_0`;
      try { return await this.source.getBundleByLogical(`Chara/Parts/Body/${alt}`); } catch { return this.source.getBundleByLogical(`Chara/Parts/Body/${rawBody}`); }
    });
    const bodyTexP = spec.tex ? this.source.getBundleByLogical(String(spec.tex).replace(/^\/+/, '')).catch(() => bodyFileP) : bodyFileP;
    const headFileP = this.source.getBundleByLogical(headLogical).catch(() => null);
    const [bodyFile, bodyTexFile, headFile] = await Promise.all([bodyFileP, bodyTexP, headFileP]);

    let bodyPart: ReturnType<typeof runSceneToGltf>;
    try { bodyPart = runSceneToGltf(bodyFile, [`@${bodyPrefab}`, bodyPrefab, `@${spec.body}`, spec.body], { strictRoot: true }); }
    catch { bodyPart = runSceneToGltf(bodyFile, [`@${bodyPrefab}`, bodyPrefab, `@${spec.body}`, spec.body], {}); }

    const parts: PartInput[] = [
      { kind: 'body', glb: bodyPart.partGlb, rootNodeIdx: bodyPart.rootNodeIdx, materialsByMesh: bodyPart.materialsByMesh, blendWeightsByMesh: bodyPart.blendWeightsByMesh, materialsByNode: bodyPart.materialsByNode, textures: [], texBundleTag: 'bodyTex' },
    ];

    if (headFile) {
      const faceCands = facePrefab ? [`@${facePrefab}`, facePrefab, `@face${faceStr}`] : [`@face${faceStr}`, `@face${hairStr}`, '@face'];
      const faceFilter = { filterMeshes: (name: string) => !/^(heart|tear|ase_|colour)/i.test(name) };
      let facePart: ReturnType<typeof runSceneToGltf>;
      try { facePart = runSceneToGltf(headFile, faceCands, { ...faceFilter, strictRoot: true }); }
      catch { facePart = runSceneToGltf(headFile, faceCands, faceFilter); }
      parts.push({ kind: 'face', glb: facePart.partGlb, rootNodeIdx: facePart.rootNodeIdx, materialsByMesh: facePart.materialsByMesh, blendWeightsByMesh: facePart.blendWeightsByMesh, materialsByNode: facePart.materialsByNode, textures: [], texBundleTag: 'head' });

      const hairCands = hairPrefab ? [`@${hairPrefab}`, hairPrefab, `@hair${hairStr}`] : [`@hair${hairStr}`, `@hair${faceStr}`, '@hair'];
      let hairPart: ReturnType<typeof runSceneToGltf> | null = null;
      try { hairPart = runSceneToGltf(headFile, hairCands, { strictRoot: true }); } catch { hairPart = null; }
      if (hairPart) {
        parts.push({ kind: 'hair', glb: hairPart.partGlb, rootNodeIdx: hairPart.rootNodeIdx, materialsByMesh: hairPart.materialsByMesh, blendWeightsByMesh: hairPart.blendWeightsByMesh, materialsByNode: hairPart.materialsByNode, textures: [], texBundleTag: 'head' });
      }
    }

    // Accessories (best-effort) with their dedicated texture bundles
    const accSpecs = Array.isArray(spec.accs) ? spec.accs.slice(0, 8) : [];
    for (let ai = 0; ai < accSpecs.length; ai++) {
      const a = accSpecs[ai];
      if (!a || !a.bundle || typeof a.bundle !== 'string' || !a.bundle.startsWith('Chara/')) continue;
      try {
        const abFile = await this.source.getBundleByLogical(a.bundle).catch(() => null);
        if (!abFile || !fs.existsSync(abFile)) continue;
        const cand = [a.prefab || '', `@${path.basename(a.bundle || '')}`].filter(Boolean);
        const ap = runSceneToGltf(abFile, cand, {});
        const ownTag = `accOwn_${ai}`;
        const extraTexTag = `accTex_${ai}`;
        const accTextures: string[] = [abFile];
        const accTexRel = this.source.findAccTextureRel(a.bundle, a.sub);
        if (accTexRel) {
          const texB = await this.source.getBundleByRel(accTexRel).catch(() => null);
          if (texB) accTextures.push(texB);
        }
        const tagMap: Record<string, string> = { [abFile]: ownTag };
        if (accTextures[1]) tagMap[accTextures[1]] = extraTexTag;
        const partTex = await this.source.exportTexturesForBundles(accTextures, tagMap);
        const accPart: PartInput = {
          kind: 'acc', glb: ap.partGlb, rootNodeIdx: ap.rootNodeIdx,
          materialsByMesh: ap.materialsByMesh, blendWeightsByMesh: ap.blendWeightsByMesh, materialsByNode: ap.materialsByNode,
          textures: partTex, texBundleTag: ownTag,
          parentBone: itemParent(a.parent || 'Head'),
          localPos: csvNums(a.pos, [0, 0, 0]).map((v, i) => (i === 0 ? -v : v)),
          localEuler: (() => { const e = csvNums(a.euler, [0, 0, 0]); return [e[0], -e[1], -e[2]]; })(),
          localScale: csvNums(a.scale, [1, 1, 1]),
        };
        parts.push(accPart);
      } catch { /* skip bad acc */ }
    }

    const tagByPath: Record<string, string> = { [bodyFile]: 'bodyMesh', [bodyTexFile]: 'bodyTex', ...(headFile ? { [headFile]: 'head' } : {}) };
    const mainTex = await this.source.exportTexturesForBundles(headFile ? [bodyTexFile, bodyFile, headFile] : [bodyTexFile, bodyFile], tagByPath);
    const allTex = [...mainTex, ...parts.filter(p => p.kind === 'acc').flatMap(p => p.textures)];
    for (const p of parts) {
      if (p.kind === 'body') p.textures = allTex.filter(t => t.bundleTag === 'bodyTex' || t.bundleTag === 'bodyMesh');
      else if (p.kind === 'face' || p.kind === 'hair') p.textures = allTex.filter(t => t.bundleTag === 'head');
      // acc parts already carry their own textures
    }

    const glb = mergeParts(parts);
    fs.writeFileSync(path.join(this.modelCacheDir, `${key}.glb`), glb);
    return glb;
  }

  async buildMaleGlb(texNum = 3, bundleStem?: string, prefabName?: string): Promise<Buffer> {
    const safeVar = Math.max(1, Math.min(999, Math.floor(Number(texNum) || 3)));
    const safeBundle = bundleStem && /^bodyblue[A-Za-z0-9_]*$/i.test(bundleStem) ? bundleStem : 'bodyblue3_0_0';
    const cleanPrefab = prefabName && /^@?[A-Za-z0-9_]+$/.test(prefabName) ? prefabName.replace(/^@/, '') : '';
    const key = md5Hex(`v9|male|${safeBundle}|${safeVar}|${cleanPrefab}`);
    const existing = this.cacheRead(key, '.glb');
    if (existing) return fs.readFileSync(existing);
    const bodyFile = await this.source.getBundleByLogical(`Chara/Parts/Body/${safeBundle}`).catch(() => this.source.getBundleByLogical('Chara/Parts/Body/bodyblue3_0_0'));
    const cands = [cleanPrefab ? `@${cleanPrefab}` : '', cleanPrefab].filter(Boolean);
    cands.push(`@bodyblue${safeVar}_0_0`);
    let part: ReturnType<typeof runSceneToGltf>;
    try {
      part = runSceneToGltf(bodyFile, cands, { strictRoot: true });
    } catch {
      try {
        const altFile = await this.source.getBundleByLogical('Chara/Parts/Body/bodyblue30_0_0');
        part = runSceneToGltf(altFile, cands, { strictRoot: true });
      } catch {
        part = runSceneToGltf(bodyFile, ['@bodyblue3_0_0', '@bodyblue3_0_0Naked'], { strictRoot: true });
      }
    }
    const textures = await this.source.exportTexturesForBundles([bodyFile], { [bodyFile]: 'male' });
    const glb = mergeParts([{
      kind: 'model', glb: part.partGlb, rootNodeIdx: part.rootNodeIdx,
      materialsByMesh: part.materialsByMesh, blendWeightsByMesh: part.blendWeightsByMesh, materialsByNode: part.materialsByNode,
      textures, texBundleTag: 'male',
    }]);
    fs.writeFileSync(path.join(this.modelCacheDir, `${key}.glb`), glb);
    return glb;
  }

  async buildUniqueGlb(modelNum: number): Promise<Buffer> {
    const safeNum = Math.max(1, Math.min(99999, Math.floor(modelNum) || 1000));
    const key = md5Hex(`v6|unique|${safeNum}`);
    const existing = this.cacheRead(key, '.glb');
    if (existing) return fs.readFileSync(existing);
    const bodyFile = await this.source.getBundleByLogical(`UniqueChara/Unique${safeNum}`);
    const part = runSceneToGltf(bodyFile, [`@Unique${safeNum}`, 'Unique'], {});
    const textures = await this.source.exportTexturesForBundles([bodyFile], { [bodyFile]: 'unique' });
    const glb = mergeParts([{
      kind: 'model', glb: part.partGlb, rootNodeIdx: part.rootNodeIdx,
      materialsByMesh: part.materialsByMesh, blendWeightsByMesh: part.blendWeightsByMesh, materialsByNode: part.materialsByNode,
      textures, texBundleTag: 'unique',
    }]);
    fs.writeFileSync(path.join(this.modelCacheDir, `${key}.glb`), glb);
    return glb;
  }

  async buildRoomGlb(roomNumOrRel: string | number): Promise<Buffer> {
    const raw = String(roomNumOrRel || 'room17').trim();
    let rel: string;
    if (raw.includes('/')) rel = raw.toLowerCase();
    else rel = `room/room_room${raw.replace(/^room/i, '').toLowerCase()}`;
    const key = md5Hex(`v6|room|${rel}`);
    const existing = this.cacheRead(key, '.glb');
    if (existing) return fs.readFileSync(existing);
    const roomFile = await this.source.getBundleByRel(rel);
    const base = path.basename(rel).replace(/^room_room/, '');
    const roomRootName = `@room${base.replace(/^room/, '')}`;
    const part = runSceneToGltf(roomFile, [roomRootName, roomRootName.slice(1)], {});
    const textures = await this.source.exportTexturesForBundles([roomFile], { [roomFile]: 'room' });
    const glb = mergeParts([{
      kind: 'model', glb: part.partGlb, rootNodeIdx: part.rootNodeIdx,
      materialsByMesh: part.materialsByMesh, blendWeightsByMesh: part.blendWeightsByMesh, materialsByNode: part.materialsByNode,
      textures, texBundleTag: 'room', dropLightMaterials: true,
    }]);
    fs.writeFileSync(path.join(this.modelCacheDir, `${key}.glb`), glb);
    return glb;
  }

  private async getRefBodyBundle(rig: 'std' | 'blue'): Promise<string> {
    if (rig === 'blue') {
      if (!this.blueBodyFile) this.blueBodyFile = await this.source.getBundleByLogical('Chara/Parts/Body/bodyblue3_0_0');
      return this.blueBodyFile;
    }
    if (!this.stdRefBodyFile) this.stdRefBodyFile = await this.source.getBundleByLogical('Chara/Parts/Body/body140_0_0');
    return this.stdRefBodyFile;
  }

  async getMotionData(motionName: string, rig: 'std' | 'blue' = 'std'): Promise<{ name: string; duration: number; tracks: Array<{ node: string; path: string; times: number[]; values: number[] }> }> {
    let rawM = String(motionName || '').trim().replace(/^human\//i, '');
    const subDir = rawM.toLowerCase().startsWith('blueman/') ? 'BlueMan/' : '';
    if (subDir) rawM = rawM.slice(8);
    if (!rawM || !/^[A-Za-z0-9_]+$/.test(rawM) || rawM.length > 80) throw new Error('非法的动作名称。');
    const candidates = [rawM, rawM.replace(/_+$/, '')];
    let animFile: string | null = null;
    let lastErr: unknown = null;
    const dirs = rig === 'blue' || subDir ? ['Human/BlueMan/', 'Human/'] : ['Human/'];
    for (const d of dirs) {
      for (const cand of [...new Set(candidates)]) {
        try { animFile = await this.source.getBundleByLogical(`Chara/Motion/${d}${cand}.anim`); break; } catch (e) { lastErr = e; }
      }
      if (animFile) break;
    }
    if (!animFile) throw (lastErr instanceof Error ? lastErr : new Error(`动作 bundle 不存在：${rawM}`));

    const cleanM = (animFile.includes('blueman') ? 'BlueMan_' : '') + rawM.replace(/_+$/, '');
    const cacheKey = `${rig}_v3_${cleanM.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const cacheFile = path.join(this.motionCacheDir, `${cacheKey}.json`);
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 20) {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }

    const refBody = await this.getRefBodyBundle(rig);
    const envA = loadUarEnv(animFile);
    const clips = [...envA.assets('AnimationClip')].map((x: { reader: unknown }) => x.reader);
    if (!clips.length) throw new Error(`动作文件内无 AnimationClip：${rawM}`);
    const rootCand = rig === 'blue' ? ['@bodyblue3_0_0', '@bodyblue'] : ['@body140_0_0', 'body140_0_0'];
    const envB = loadUarEnv(refBody);
    const rootReader = findPrefabRoot(envB, rootCand);
    const raw = animPkg.sceneToGltf(envB, rootReader, { clips });
    let bytes: Buffer;
    if (Buffer.isBuffer(raw)) bytes = raw;
    else if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    else bytes = Buffer.from(Uint8Array.from(Object.values(raw as Record<string, number>)));
    const g = parseGlb(bytes);
    const anim = (g.json.animations || [])[0];
    if (!anim) throw new Error(`动作曲线导出为空：${rawM}`);

    const readFloatAcc = (idx: number): number[][] => {
      const a = (g.json.accessors || [])[idx];
      if (!a || a.bufferView === undefined) return [];
      const bv = (g.json.bufferViews || [])[a.bufferView];
      if (!bv) return [];
      let compCount = 1;
      if (a.type === 'VEC3') compCount = 3;
      else if (a.type === 'VEC4') compCount = 4;
      else if (a.type === 'VEC2') compCount = 2;
      const stride = bv.byteStride || compCount * 4;
      const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
      const count = a.count || 0;
      const rows: number[][] = [];
      for (let i = 0; i < count; i++) {
        const row: number[] = [];
        for (let j = 0; j < compCount; j++) row.push(g.bin.readFloatLE(base + i * stride + j * 4));
        rows.push(row);
      }
      return rows;
    };

    const tracks: Array<{ node: string; path: string; times: number[]; values: number[] }> = [];
    let duration = 0;
    for (const ch of anim.channels) {
      const nodeName = g.json.nodes?.[ch.target.node ?? -1]?.name;
      if (!nodeName) continue;
      const s = anim.samplers[ch.sampler];
      if (!s) continue;
      const times = readFloatAcc(s.input).map(r => Math.round(r[0] * 10000) / 10000);
      const vals = readFloatAcc(s.output).map(r => r.map(v => Math.round(v * 100000) / 100000)).flat();
      if (times.length && vals.length) {
        duration = Math.max(duration, times[times.length - 1]);
        tracks.push({ node: nodeName, path: ch.target.path, times, values: vals });
      }
    }
    // Humanoid clips store body translation in RootT float curves (not exported by sceneToGltf).
    try {
      if (!tracks.some(t => t.node === 'Hips' && t.path === 'position')) {
        const avList = [...envB.assets('Avatar')] as Array<{ reader?: unknown; read?: () => unknown }>;
        const avItem = avList.length ? avList[0] : null;
        const avReader = (avItem?.reader || avItem) as { read?: () => unknown } | null;
        const avData = avReader?.read ? avReader.read() as Record<string, unknown> : null;
        const avatarObj = avData?.m_Avatar as Record<string, unknown> | undefined;
        const humanObj = avatarObj?.m_Human as Record<string, unknown> | undefined;
        const humanData = humanObj?.data as Record<string, unknown> | undefined;
        const humanScale = Number(humanData?.m_Scale) || 1;
        const cc = animPkg.clipCurves(envA, clips[0]);
        const rootCurves = ['RootT.x', 'RootT.y', 'RootT.z'].map(a =>
          (cc.float as Array<{ attribute?: string; classId?: number; path?: string; keyframes: Array<{ time: number; value: number }> }>)
            .find(c => c.classId === 95 && c.path === '' && c.attribute === a));
        if (rootCurves.some(Boolean)) {
          const tsSet = new Set<number>();
          for (const rc of rootCurves) if (rc) for (const k of rc.keyframes) tsSet.add(Math.fround(k.time));
          const rawTimes = [...tsSet].sort((a, b) => a - b);
          const sampleCurve = (rc: { keyframes: Array<{ time: number; value: number }> } | undefined, t: number, def: number): number => {
            if (!rc || !rc.keyframes.length) return def;
            const ks = rc.keyframes;
            if (t <= ks[0].time) return ks[0].value;
            if (t >= ks[ks.length - 1].time) return ks[ks.length - 1].value;
            let lo = 0, hi = ks.length - 1;
            while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ks[mid].time <= t) lo = mid; else hi = mid; }
            const t0 = ks[lo].time, t1 = ks[hi].time;
            const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
            return ks[lo].value + (ks[hi].value - ks[lo].value) * u;
          };
          const posTimes: number[] = [];
          const values: number[] = [];
          for (const t of rawTimes) {
            const vx = sampleCurve(rootCurves[0], t, 0) * humanScale;
            const vy = sampleCurve(rootCurves[1], t, 1) * humanScale;
            const vz = sampleCurve(rootCurves[2], t, 0) * humanScale;
            posTimes.push(Math.round(t * 1e4) / 1e4);
            values.push(Math.round(-vx * 1e5) / 1e5, Math.round(vy * 1e5) / 1e5, Math.round(vz * 1e5) / 1e5);
          }
          if (posTimes.length) {
            tracks.push({ node: 'Hips', path: 'position', times: posTimes, values });
            duration = Math.max(duration, rawTimes[rawTimes.length - 1]);
          }
        }
      }
    } catch { /* position track optional */ }
    const out = { name: anim.name || cleanM, duration: Math.round(duration * 1000) / 1000, tracks };
    writeJsonAtomicLocal(cacheFile, out);
    return out;
  }
}

function writeJsonAtomicLocal(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
