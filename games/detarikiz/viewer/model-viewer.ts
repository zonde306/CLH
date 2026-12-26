import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export interface MotionTrack { node: string; path: string; times: number[]; values: number[] }
export interface MotionData { name: string; duration: number; tracks: MotionTrack[] }
export interface CostumeListItem { key: string; label?: string; costumeId?: number }
export interface CharMeta {
  morphNames: string[];
  facials: Record<string, number[]>;
  character: { charId?: number; name?: string; defaultCostumeKey?: string; costumeList?: Array<string | CostumeListItem>; motions?: string[] } | null;
}

const glbCache = new Map<string, Promise<ArrayBuffer>>();
const motionJsonCache = new Map<string, Promise<MotionData>>();
const clipCache = new Map<string, THREE.AnimationClip>();
const charMetaCache = new Map<number, Promise<CharMeta>>();
const loader = new GLTFLoader();
// Use DOM <img> TextureLoader instead of ImageBitmapLoader (which fetches blob: URLs
// and gets blocked by the shell CSP `connect-src 'self'` policy).
loader.register(parser => {
  parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
  return { name: 'detarikiz-dom-texture-loader' };
});

export function apiBaseFromAssetRoot(assetRoot?: string): string {
  const ar = String(assetRoot || 'library/');
  return ar.replace(/library\/?$/, 'api/');
}

export function resolveUrlFromApiBase(apiBase: string): string {
  try { return new URL(apiBase, location.href).origin; } catch { return location.origin; }
}

export function fetchGlbCached(url: string): Promise<ArrayBuffer> {
  if (glbCache.has(url)) return glbCache.get(url)!;
  const p = fetch(url).then(async res => {
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.arrayBuffer();
  }).catch(err => { glbCache.delete(url); throw err; });
  glbCache.set(url, p);
  return p;
}

export function fetchMotionJson(apiBase: string, name: string, rig: 'std' | 'blue' = 'std'): Promise<MotionData> {
  const key = `${rig}|${name}`;
  if (motionJsonCache.has(key)) return motionJsonCache.get(key)!;
  const url = `${apiBase}motion3d?m=${encodeURIComponent(name)}&rig=${rig}`;
  const p = fetch(url).then(async res => {
    if (!res.ok) throw new Error(`动作 ${name} 不存在`);
    return res.json() as Promise<MotionData>;
  }).catch(err => { motionJsonCache.delete(key); throw err; });
  motionJsonCache.set(key, p);
  return p;
}

export async function getAnimationClip(apiBase: string, modelRoot: THREE.Object3D, name: string, rig: 'std' | 'blue' = 'std'): Promise<THREE.AnimationClip> {
  const ck = `${rig}|${name}`;
  if (clipCache.has(ck)) return clipCache.get(ck)!;
  const data = await fetchMotionJson(apiBase, name, rig);
  const tracks: THREE.KeyframeTrack[] = [];
  for (const t of data.tracks || []) {
    if (!t.node || !t.times?.length || !modelRoot.getObjectByName(t.node)) continue;
    if (t.path === 'rotation' && t.values.length === t.times.length * 4) {
      tracks.push(new THREE.QuaternionKeyframeTrack(`${t.node}.quaternion`, t.times, t.values));
    } else if (t.path === 'position' && t.values.length === t.times.length * 3) {
      tracks.push(new THREE.VectorKeyframeTrack(`${t.node}.position`, t.times, t.values));
    } else if (t.path === 'scale' && t.values.length === t.times.length * 3) {
      tracks.push(new THREE.VectorKeyframeTrack(`${t.node}.scale`, t.times, t.values));
    }
  }
  if (!tracks.length) throw new Error(`动作 ${name} 无匹配骨骼轨道`);
  const clip = new THREE.AnimationClip(data.name || name, data.duration || -1, tracks);
  clipCache.set(ck, clip);
  return clip;
}

export function fetchCharMeta(apiBase: string, charId: number): Promise<CharMeta> {
  if (charMetaCache.has(charId)) return charMetaCache.get(charId)!;
  const url = `${apiBase}char3dmeta?c=${encodeURIComponent(String(charId))}`;
  const p = fetch(url).then(async res => {
    if (!res.ok) throw new Error(`角色资料加载失败 (${res.status})`);
    return res.json() as Promise<CharMeta>;
  }).catch(err => { charMetaCache.delete(charId); throw err; });
  charMetaCache.set(charId, p);
  return p;
}

export async function loadCharMetaSafe(apiBase: string, charId: number): Promise<CharMeta> {
  if (charMetaCache.has(charId)) return charMetaCache.get(charId)!;
  return fetchCharMeta(apiBase, charId).catch(() => ({ morphNames: [], facials: {}, character: null }));
}

const D2R = Math.PI / 180;
const MIRROR_M4 = new THREE.Matrix4().makeScale(-1, 1, 1);

/** Place an object using CSL Unity world position/euler degrees/scale inside our mirrored-X scene. */
export function applyUnityTransform(obj: THREE.Object3D, p?: number[], e?: number[], sc?: number) {
  const px = Array.isArray(p) && p.length >= 3 ? Number(p[0]) || 0 : 0;
  const py = Array.isArray(p) && p.length >= 3 ? Number(p[1]) || 0 : 0;
  const pz = Array.isArray(p) && p.length >= 3 ? Number(p[2]) || 0 : 0;
  obj.position.set(-px, py, pz);
  const ex = Array.isArray(e) && e.length >= 3 ? Number(e[0]) || 0 : 0;
  const ey = Array.isArray(e) && e.length >= 3 ? Number(e[1]) || 0 : 0;
  const ez = Array.isArray(e) && e.length >= 3 ? Number(e[2]) || 0 : 0;
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(ex * D2R, ey * D2R, ez * D2R, 'YXZ'));
  m.premultiply(MIRROR_M4).multiply(MIRROR_M4);
  obj.quaternion.setFromRotationMatrix(m);
  const s = typeof sc === 'number' && sc > 0.01 && sc < 100 ? sc : 1;
  obj.scale.setScalar(s);
}

/** Apply Unity CSL camera (position, euler degrees, fov) to a Three.js PerspectiveCamera. */
export function applyUnityCamera(camera: THREE.PerspectiveCamera, cam?: { p?: number[]; e?: number[]; f?: number }) {
  const p = cam?.p && cam.p.length >= 3 ? cam.p : [0, 1.4, 2.4];
  const e = cam?.e && cam.e.length >= 3 ? cam.e : [0, 0, 0];
  camera.position.set(-(Number(p[0]) || 0), Number(p[1]) || 0, Number(p[2]) || 0);
  const qU = new THREE.Quaternion().setFromEuler(new THREE.Euler((Number(e[0]) || 0) * D2R, (Number(e[1]) || 0) * D2R, (Number(e[2]) || 0) * D2R, 'YXZ'));
  const fwdU = new THREE.Vector3(0, 0, 1).applyQuaternion(qU);
  const upU = new THREE.Vector3(0, 1, 0).applyQuaternion(qU);
  camera.up.set(-upU.x, upU.y, upU.z).normalize();
  camera.lookAt(camera.position.x - fwdU.x, camera.position.y + fwdU.y, camera.position.z + fwdU.z);
  camera.fov = cam?.f && cam.f >= 5 && cam.f <= 120 ? cam.f : 30;
  camera.updateProjectionMatrix();
}

export interface MorphTargetMesh extends THREE.Mesh {
  morphTargetInfluences?: number[];
  morphTargetDictionary?: Record<string, number>;
}

export function collectMorphMeshes(root: THREE.Object3D): MorphTargetMesh[] {
  const out: MorphTargetMesh[] = [];
  root.traverse(obj => {
    const m = obj as MorphTargetMesh;
    if (m.isMesh && m.morphTargetInfluences && m.morphTargetInfluences.length && m.morphTargetDictionary) {
      if (m.morphTargetDictionary.all_normal !== undefined || m.morphTargetInfluences.length === 26) out.push(m);
    }
  });
  return out;
}

export const activeModelPlayers = new Set<DetarikiModelPlayer>();

export function applyFacialWeights(meshes: MorphTargetMesh[], weights: number[] | null | undefined): number[] {
  const base = new Array(26).fill(0);
  for (let i = 0; i < Math.min(26, weights?.length || 0); i++) base[i] = Math.max(0, Math.min(1, Number(weights?.[i]) || 0));
  for (const m of meshes) {
    const infl = m.morphTargetInfluences!;
    for (let i = 0; i < infl.length && i < 26; i++) infl[i] = base[i];
  }
  return base;
}

export function applyBlinkOverlay(meshes: MorphTargetMesh[], base: number[], blinkWeight: number) {
  if (blinkWeight <= 0.001) return;
  for (const m of meshes) {
    const idx = m.morphTargetDictionary?.eye_blink;
    if (idx !== undefined && m.morphTargetInfluences) {
      m.morphTargetInfluences[idx] = Math.max(base[idx] || 0, blinkWeight);
    }
  }
}

export function parseGlbScene(buf: ArrayBuffer): Promise<THREE.Group> {
  return new Promise((resolve, reject) => {
    loader.parse(buf, '', gltf => resolve(gltf.scene), err => reject(err instanceof Error ? err : new Error(String(err))));
  });
}

export function blinkCurve(timeSec: number): number {
  // 0.18s blink every 4.2 seconds
  const phase = timeSec % 4.2;
  if (phase > 0.18) return 0;
  return Math.sin((phase / 0.18) * Math.PI);
}

function disposeObject(root: THREE.Object3D) {
  const seenGeo = new Set<unknown>(), seenMat = new Set<unknown>(), seenTex = new Set<unknown>();
  root.traverse(obj => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.geometry && !seenGeo.has(mesh.geometry)) { seenGeo.add(mesh.geometry); mesh.geometry.dispose(); }
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m || seenMat.has(m)) continue;
      seenMat.add(m);
      const std = m as THREE.MeshStandardMaterial;
      if (std.map && !seenTex.has(std.map)) { seenTex.add(std.map); std.map.dispose(); }
      m.dispose();
    }
  });
}

export class DetarikiModelPlayer {
  container: HTMLElement;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  modelRoot: THREE.Object3D | null = null;
  mixer: THREE.AnimationMixer | null = null;
  currentAction: THREE.AnimationAction | null = null;
  morphMeshes: MorphTargetMesh[] = [];
  baseMorph: number[] = new Array(26).fill(0);
  animName = '';
  clock = new THREE.Clock();
  elapsed = 0;
  raf = 0;
  ro: ResizeObserver | null = null;
  token = 0;
  destroyed = false;
  framing: 'bust' | 'full' = 'bust';
  apiBase = 'api/';
  assetRoot = 'library/';
  charMeta: CharMeta | null = null;
  charId = 0;
  costumeKey = '';
  dataLoaded = false;
  onReady?: () => void;

  constructor(container: HTMLElement) {
    this.container = container;
    activeModelPlayers.add(this);
    container.classList.add('dtk-model-stage');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setClearColor(0x1b2336, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const cvs = this.renderer.domElement;
    cvs.className = 'dtk-webgl-canvas';
    cvs.style.position = 'absolute';
    cvs.style.inset = '0';
    cvs.style.width = '100%';
    cvs.style.height = '100%';
    cvs.style.display = 'block';
    container.appendChild(cvs);

    this.scene = new THREE.Scene();
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const dir = new THREE.DirectionalLight(0xffffff, 1.5);
    dir.position.set(1.5, 3, 4);
    this.scene.add(dir);

    const { w, h } = this.sizeOf();
    this.camera = new THREE.PerspectiveCamera(30, w / h, 0.03, 300);
    this.camera.position.set(0, 1.35, 1.25);
    this.controls = new OrbitControls(this.camera, cvs);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.minDistance = 0.3;
    this.controls.maxDistance = 12;

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.loop();
  }

  private sizeOf(): { w: number; h: number } {
    const rect = this.container.getBoundingClientRect();
    return { w: Math.max(16, rect.width || 640), h: Math.max(16, rect.height || 360) };
  }

  private resize() {
    if (this.destroyed) return;
    const { w, h } = this.sizeOf();
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private loop = () => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(0.1, this.clock.getDelta());
    this.elapsed += dt;
    if (this.mixer) this.mixer.update(dt);
    if (this.morphMeshes.length) applyBlinkOverlay(this.morphMeshes, this.baseMorph, blinkCurve(this.elapsed));
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  async load(model: any, options: any = {}): Promise<void> {
    const t = ++this.token;
    this.dataLoaded = false;
    const charId = Number(model?.charId || 0);
    const cos = model?.costumeKey || model?.cos || '';
    const apiBase = apiBaseFromAssetRoot(options?.assetRoot);
    this.apiBase = apiBase;
    this.assetRoot = String(options?.assetRoot || 'library/');
    this.charId = charId;
    this.costumeKey = cos;
    let url: string;
    if (model?.modelKind === 'male') url = `${apiBase}model3d?k=male&tex=${encodeURIComponent(String(model.tex || 3))}`;
    else if (model?.modelKind === 'room') url = `${apiBase}model3d?k=room&u=${encodeURIComponent(String(model.u || '17'))}`;
    else url = `${apiBase}model3d?k=char&cos=${encodeURIComponent(cos)}&c=${encodeURIComponent(String(charId))}`;

    const [buf, meta] = await Promise.all([
      fetchGlbCached(url),
      charId ? loadCharMetaSafe(apiBase, charId) : Promise.resolve(null),
    ]);
    this.charMeta = meta;
    if (this.destroyed || t !== this.token) return;
    const sceneObj = await parseGlbScene(buf);
    if (this.destroyed || t !== this.token) return;
    this.clearModel();
    this.modelRoot = sceneObj;
    this.scene.add(sceneObj);
    this.mixer = new THREE.AnimationMixer(sceneObj);
    this.morphMeshes = collectMorphMeshes(sceneObj);
    this.baseMorph = applyFacialWeights(this.morphMeshes, this.charMeta?.facials?.normal);

    const anim = options?.animation || model?.defaultAnimation || 'm_standup_idle_1';
    await this.setAnimation(anim);
    if (this.destroyed || t !== this.token) return;
    this.framePortrait(this.framing);
    this.dataLoaded = true;
    this.container.dataset.modelLoaded = '1';
    this.container.dataset.modelCos = cos;
    this.renderer.render(this.scene, this.camera);
    this.onReady?.();
  }

  async setAnimation(name: string): Promise<void> {
    if (!this.mixer || !this.modelRoot || !name) return;
    this.animName = name;
    const actionClip = await getAnimationClip(this.apiBase, this.modelRoot, name, 'std')
      .catch(() => getAnimationClip(this.apiBase, this.modelRoot!, 'm_standup_idle_1', 'std'));
    if (!this.mixer || this.destroyed) return;
    const nextAction = this.mixer.clipAction(actionClip);
    nextAction.reset().setLoop(THREE.LoopRepeat, Infinity).fadeIn(0.2).play();
    if (this.currentAction && this.currentAction !== nextAction) this.currentAction.fadeOut(0.2);
    this.currentAction = nextAction;
    this.mixer.update(0.01);
  }

  applyFacial(nameOrWeights: string | number[]) {
    if (!this.morphMeshes.length) return;
    let weights: number[] | undefined;
    if (Array.isArray(nameOrWeights)) weights = nameOrWeights;
    else {
      const f = this.charMeta?.facials || {};
      weights = f[nameOrWeights] || f[String(nameOrWeights).toLowerCase()] || f.normal;
    }
    this.baseMorph = applyFacialWeights(this.morphMeshes, weights);
  }

  async loadCostume(costumeKey: string): Promise<void> {
    this.dataLoaded = false;
    this.container.dataset.modelLoaded = '0';
    await this.load({ charId: this.charId, costumeKey }, { assetRoot: this.assetRoot, animation: this.animName || 'm_standup_idle_1' });
  }

  setFraming(mode: 'bust' | 'full') {
    this.framing = mode;
    this.framePortrait(mode);
  }

  private framePortrait(mode: 'bust' | 'full') {
    if (!this.modelRoot) return;
    const head = this.modelRoot.getObjectByName('Head');
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    const h = Math.max(1.2, box.max.y - box.min.y);
    if (mode === 'full') {
      const cy = (box.min.y + box.max.y) / 2;
      this.camera.position.set((box.min.x + box.max.x) / 2, cy, box.max.z + h * 1.35);
      this.controls.target.set(0, cy, 0);
    } else {
      const headPos = new THREE.Vector3();
      if (head) head.getWorldPosition(headPos); else headPos.set(0, h * 0.82, 0);
      this.camera.position.set(headPos.x, headPos.y - 0.06, headPos.z + h * 0.56);
      this.controls.target.set(headPos.x, headPos.y - 0.08, headPos.z);
    }
    this.camera.up.set(0, 1, 0);
    this.camera.fov = 30;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  clearModel() {
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      disposeObject(this.modelRoot);
      this.modelRoot = null;
    }
    this.mixer = null;
    this.currentAction = null;
    this.morphMeshes = [];
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.token++;
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    this.controls.dispose();
    this.clearModel();
    try { this.renderer.dispose(); } catch { /* ignore */ }
    this.renderer.domElement.remove();
    activeModelPlayers.delete(this);
  }
}
