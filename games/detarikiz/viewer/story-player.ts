import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import {
  applyFacialWeights, applyUnityCamera, applyUnityTransform, blinkCurve, collectMorphMeshes,
  fetchGlbCached, getAnimationClip, loadCharMetaSafe, parseGlbScene, type MorphTargetMesh,
} from './model-viewer.ts';

interface CompactStage {
  bg?: string; bgm?: string; bgv?: boolean; bgp?: number[]; bge?: number[]; room?: string; cam?: { p?: number[]; e?: number[]; f?: number };
  slots?: Record<string, { id?: number; v?: boolean; m?: string; ms?: number; f?: string; p?: number[]; e?: number[]; sc?: number; cos?: string; ho?: boolean }>;
  male?: { v?: boolean; m?: string; ms?: number; tex?: number; prefab?: string; p?: number[]; e?: number[] };
  npcs?: Record<string, { m?: number; v?: boolean; p?: number[]; e?: number[]; anim?: string }>;
}

interface StoryDoc {
  id?: string; title?: string; voices?: string[]; stages: CompactStage[];
  nodes: Array<[string, number, string, number, number]>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const mediaPromises = new Map<string, Promise<{ file: string }>>();
export function makeMediaResolver(assetRoot: string) {
  const apiBase = String(assetRoot || 'library/').replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string): Promise<{ file: string }> => {
    const key = `${kind}|${u}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`;
    const p = fetch(url).then(async res => {
      const body = await res.json();
      if (!res.ok || !body.file) throw new Error(body.error || `HTTP ${res.status}`);
      return body as { file: string };
    }).catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, p);
    return p;
  };
}

function disposeTree(root: THREE.Object3D) {
  root.traverse(o => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.geometry?.dispose();
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mt of mats) {
      const std = mt as THREE.MeshStandardMaterial;
      if (std?.map) std.map.dispose();
      mt?.dispose();
    }
  });
}

interface SlotHolder {
  key: string;
  root: THREE.Group;
  body: THREE.Group;
  mixer: THREE.AnimationMixer | null;
  action: THREE.AnimationAction | null;
  loadedCos: string;
  desiredCos: string;
  failedCos: string;
  desiredMs: number;
  desiredMotion: string;
  playedMotion: string;
  motionPending: boolean;
  motionToken: number;
  token: number;
  morphMeshes: MorphTargetMesh[];
  baseMorph: number[];
  facialName: string;
  charId: number;
  rig: 'std' | 'blue';
  visible: boolean;
}

function newHolder(key: string, scene: THREE.Scene, rig: 'std' | 'blue' = 'std'): SlotHolder {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);
  scene.add(root);
  return {
    key, root, body, mixer: null, action: null, loadedCos: '', desiredCos: '', failedCos: '', desiredMs: 1, desiredMotion: 'm_standup_idle_1', playedMotion: '',
    motionPending: false, motionToken: 0, token: 0, morphMeshes: [], baseMorph: new Array(26).fill(0), facialName: 'normal', charId: 0, rig, visible: false,
  };
}

export class DetarikiStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  asset: (file: string) => string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  apiBase: string;

  stageOuter: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  canvasWrap: HTMLDivElement;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  roomGroup: THREE.Group;

  dialogueBox: HTMLDivElement;
  speakerEl: HTMLDivElement;
  textEl: HTMLDivElement;
  hintEl: HTMLSpanElement;
  endOverlay: HTMLDivElement;
  loadingBadge: HTMLDivElement;

  topbar: HTMLDivElement;
  counter: HTMLSpanElement;
  titleBadge: HTMLSpanElement;
  voiceBadge: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  camButton: HTMLButtonElement;
  backlogButton: HTMLButtonElement;

  backlogOverlay: HTMLDivElement;
  backlogList: HTMLDivElement;
  positionEl: HTMLSpanElement;
  controlsBar: StoryControls;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;

  data: StoryDoc | null = null;
  nodes: Array<[string, number, string, number, number]> = [];
  stages: CompactStage[] = [];
  pos = 0;
  history: number[] = [];
  backlog: Array<{ s: string; t: string }> = [];
  typing = false;
  fullText = '';
  typeTimer: ReturnType<typeof setInterval> | null = null;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  freeCamera = false;
  voiceSeq = 0;
  bgmSeq = 0;
  currentBgm = '';
  currentRoom = '';
  currentCam: CompactStage['cam'] = undefined;
  destroyed = false;
  clock = new THREE.Clock();
  elapsed = 0;
  raf = 0;
  ro: ResizeObserver | null = null;

  slots = new Map<string, SlotHolder>();
  maleHolder: SlotHolder | null = null;
  facialsMap = new Map<number, Record<string, number[]>>();
  private stageApplySeq = 0;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options || {};
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.resolveMedia = makeMediaResolver(options.assetRoot || 'library/');
    this.apiBase = String(options.assetRoot || 'library/').replace(/library\/?$/, 'api/');
    host.classList.add('dtk-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'でたりきZX 3D剧情，点击画面或按空格继续');

    this.stageOuter = el('div', 'dtk-stage-outer');
    this.stage = el('div', 'dtk-stage');
    this.bgImg = el('img', 'dtk-bg');
    this.bgImg.alt = '';
    this.bgImg.hidden = true;
    this.canvasWrap = el('div', 'dtk-canvas-wrap');

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(1280, 720, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x141b29, 0);
    this.renderer.domElement.className = 'dtk-story-canvas';
    this.canvasWrap.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.8));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(1.5, 4, 3);
    this.scene.add(dir);
    this.camera = new THREE.PerspectiveCamera(30, 1280 / 720, 0.03, 400);
    this.roomGroup = new THREE.Group();
    this.scene.add(this.roomGroup);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enabled = false;
    this.controls.enableDamping = true;

    this.dialogueBox = el('div', 'dtk-dialogue');
    this.speakerEl = el('div', 'dtk-speaker');
    this.textEl = el('div', 'dtk-text');
    this.hintEl = el('span', 'dtk-hint', '▼ 点击继续');
    this.dialogueBox.append(this.speakerEl, this.textEl, this.hintEl);

    this.loadingBadge = el('div', 'dtk-loading-badge', '');
    this.loadingBadge.hidden = true;

    this.endOverlay = el('div', 'dtk-end-overlay');
    this.endOverlay.hidden = true;
    const replayBtn = el('button', 'secondary-button dtk-replay-btn', '重新播放');
    replayBtn.type = 'button';
    replayBtn.addEventListener('click', e => { e.stopPropagation(); this.restart(); }, { signal: this.events.signal });
    this.endOverlay.append(el('div', 'dtk-end-label', '本段剧情已播放完毕'), replayBtn);

    this.stage.append(this.bgImg, this.canvasWrap, this.dialogueBox, this.loadingBadge, this.endOverlay);

    this.topbar = el('div', 'dtk-topbar');
    this.counter = el('span', 'dtk-counter', '0 / 0');
    this.titleBadge = el('span', 'dtk-title-badge');
    this.voiceBadge = el('button', 'dtk-voice-badge', '');
    this.voiceBadge.type = 'button';
    this.voiceBadge.hidden = true;
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.replayVoice(); }, { signal: this.events.signal });

    const mkBtn = (cls: string, label: string, fn: () => void) => {
      const b = el('button', `dtk-tool-btn ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(); }, { signal: this.events.signal });
      return b;
    };
    this.backlogButton = mkBtn('dtk-open-backlog', '记录', () => this.toggleBacklog());
    this.autoButton = mkBtn('dtk-toggle-auto', '自动', () => this.toggleAuto());
    this.voiceButton = mkBtn('dtk-toggle-voice', '语音:开', () => this.toggleVoice());
    this.bgmButton = mkBtn('dtk-toggle-bgm', 'BGM:开', () => this.toggleBgm());
    this.camButton = mkBtn('dtk-toggle-cam', '自由视角', () => this.toggleFreeCamera());
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.topbar.append(this.counter, this.titleBadge, this.voiceBadge, this.backlogButton, this.autoButton, this.voiceButton, this.bgmButton, this.camButton);
    this.stageOuter.append(this.topbar, this.stage);

    this.backlogOverlay = el('div', 'dtk-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const blBox = el('div', 'dtk-backlog-box');
    const blHead = el('div', 'dtk-backlog-head');
    const blClose = el('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', e => { e.stopPropagation(); this.toggleBacklog(false); }, { signal: this.events.signal });
    blHead.append(el('span', '', '剧情记录'), blClose);
    this.backlogList = el('div', 'dtk-backlog-list');
    blBox.append(blHead, this.backlogList);
    this.backlogOverlay.append(blBox);
    this.backlogOverlay.addEventListener('click', e => { if (e.target === this.backlogOverlay) this.toggleBacklog(false); }, { signal: this.events.signal });

    host.append(this.stageOuter, this.backlogOverlay);

    this.positionEl = el('span', 'dtk-position');
    this.controlsBar = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { className: 'dtk-controls', position: this.positionEl, onError: err => this.options.onError?.(err) });
    host.append(this.controlsBar.element);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    // SAFETY: globalThis is a mutable property bag; attach debug handle for automated verification.
    (globalThis as unknown as Record<string, unknown>).__dtkStoryPlayer = this;
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.22;

    this.stageOuter.addEventListener('click', e => {
      if ((e.target as HTMLElement | null)?.closest('button, select')) return;
      this.onStageTap();
    }, { signal: this.events.signal });

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      const dlg = this.host.closest('dialog');
      if (dlg && !dlg.open) return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        if ((e.target as HTMLElement | null)?.tagName === 'SELECT') return;
        e.preventDefault();
        this.onStageTap();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.previous();
      }
    }, { signal: this.events.signal });

    this.voiceAudio.addEventListener('ended', () => {
      if (this.autoPlay) this.scheduleAuto(700);
    }, { signal: this.events.signal });

    this.resizeStage();
    this.ro = new ResizeObserver(() => this.resizeStage());
    this.ro.observe(this.stageOuter);
    this.loop();
  }

  private resizeStage() {
    const w = this.stageOuter.getBoundingClientRect().width || 1280;
    const s = w / 1280;
    this.stage.style.transform = `scale(${s})`;
    this.stageOuter.style.height = `${720 * s + 44}px`;
  }

  async load(data: StoryDoc) {
    this.data = data;
    this.stages = Array.isArray(data.stages) ? data.stages : [];
    this.nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const charIds: number[] = [];
    for (const st of this.stages) {
      for (const sl of Object.values(st.slots || {})) {
        if (sl?.id && sl.v && !charIds.includes(sl.id)) charIds.push(sl.id);
      }
    }
    await Promise.all(charIds.slice(0, 12).map(id => loadCharMetaSafe(this.apiBase, id).then(m => {
      this.facialsMap.set(id, m.facials || {});
    })));
    if (this.destroyed) return;

    this.titleBadge.textContent = String(data.title || '').slice(0, 36);
    this.controlsBar.previous.disabled = this.controlsBar.next.disabled = this.controlsBar.restart.disabled = false;
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(String(this.options.positionKey || '')) || '0');
      if (Number.isInteger(saved) && saved > 0 && saved < this.nodes.length) start = saved;
    } catch { /* ignore */ }
    this.host.dataset.storyReady = '1';
    this.renderNode(start, false);
  }

  private loop = () => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(0.1, this.clock.getDelta());
    this.elapsed += dt;
    for (const h of [...this.slots.values(), ...(this.maleHolder ? [this.maleHolder] : [])]) {
      if (h.mixer && h.visible) h.mixer.update(dt);
      if (h.morphMeshes.length && h.visible) {
        for (const m of h.morphMeshes) {
          const idx = m.morphTargetDictionary?.eye_blink;
          if (idx !== undefined && m.morphTargetInfluences && (h.baseMorph[idx] || 0) < 0.6) {
            m.morphTargetInfluences[idx] = Math.max(h.baseMorph[idx] || 0, blinkCurve(this.elapsed));
          }
        }
      }
    }
    if (this.freeCamera) this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private renderNode(index: number, recordHistory = true) {
    if (this.destroyed || !this.nodes.length) return;
    if (index < 0 || index >= this.nodes.length) {
      this.showEnd();
      return;
    }
    this.clearAutoTimer();
    if (recordHistory) this.history.push(this.pos);
    this.pos = index;
    try { localStorage.setItem(String(this.options.positionKey || ''), String(index)); } catch { /* ignore */ }

    const nd = this.nodes[index];
    this.endOverlay.hidden = true;
    this.counter.textContent = `${index + 1} / ${this.nodes.length}`;
    this.positionEl.textContent = `${index + 1} / ${this.nodes.length}`;
    this.stage.dataset.nodeIndex = String(index);

    const stIdx = Number(nd[4]) || 0;
    const stage = this.stages[stIdx];
    if (stage) void this.applyStage(stage, stIdx);

    this.speakerEl.textContent = nd[0] || '';
    this.speakerEl.hidden = !nd[0];
    this.fullText = nd[2] || '';
    this.backlog.push({ s: nd[0] || '旁白', t: this.fullText });
    this.startTypewriter(this.fullText);

    if (nd[3] >= 0 && this.data?.voices?.[nd[3]]) {
      this.playVoice(this.data.voices[nd[3]]);
    } else {
      this.voiceSeq++;
      this.voiceAudio.pause();
      this.voiceBadge.hidden = true;
      this.voiceBadge.removeAttribute('data-tag');
      if (this.autoPlay) this.scheduleAuto();
    }
  }

  private async applyStage(st: CompactStage, stIdx: number) {
    const seq = ++this.stageApplySeq;
    this.stage.dataset.stageIdx = String(stIdx);
    // Camera
    this.currentCam = st.cam;
    if (!this.freeCamera) this.applyStoryCamera(st);

    // Room
    const roomId = String(st.room || '');
    this.roomGroup.visible = st.bgv !== false;
    applyUnityTransform(this.roomGroup, st.bgp || [0, 0, 0], st.bge || [0, 0, 0], 1);
    if (roomId !== this.currentRoom) {
      this.currentRoom = roomId;
      if (roomId) void this.loadRoom(roomId, seq); else this.clearRoom();
    }

    // Fallback 2D background (used until 3D room loaded or if room has no model)
    const bgKey = typeof st.bg === 'string' ? st.bg : '';
    if (st.bgv === false) {
      this.bgImg.hidden = true;
    } else if (bgKey && !this.roomGroup.children.length) {
      this.resolveMedia('bg', bgKey).then(res => {
        if (this.destroyed || this.roomGroup.children.length || st.bgv === false) return;
        this.bgImg.src = this.asset(res.file);
        this.bgImg.hidden = false;
      }).catch(() => {});
    }

    // BGM
    const bgmName = typeof st.bgm === 'string' ? st.bgm : '';
    if (bgmName && bgmName !== this.currentBgm) {
      this.currentBgm = bgmName;
      this.playBgm(bgmName);
    }

    // Slots
    const seenSlots = new Set<string>();
    for (const [sk, sl] of Object.entries(st.slots || {})) {
      if (!sl || !sl.v || !sl.cos) continue;
      seenSlots.add(sk);
      const holder = this.getOrCreateSlot(sk);
      holder.visible = true;
      holder.root.visible = true;
      applyUnityTransform(holder.root, sl.p, sl.e, sl.sc);
      if (sl.id) {
        holder.charId = sl.id;
        const fn = String(sl.f || 'normal');
        holder.facialName = fn;
        if (this.facialsMap.has(sl.id)) {
          this.applyHolderFacial(holder);
        } else {
          loadCharMetaSafe(this.apiBase, sl.id).then(m => {
            if (this.destroyed) return;
            this.facialsMap.set(sl.id!, m.facials || {});
            if (holder.facialName === fn) this.applyHolderFacial(holder);
          });
        }
      }
      holder.desiredMs = typeof sl.ms === 'number' && sl.ms > 0 ? sl.ms : 1;
      if (holder.action) holder.action.setEffectiveTimeScale(holder.desiredMs);
      if (holder.desiredCos !== sl.cos) {
        holder.desiredCos = sl.cos;
        const tk = ++holder.token;
        holder.loadedCos = '';
        holder.failedCos = '';
        const url = `${this.apiBase}model3d?k=char&cos=${encodeURIComponent(sl.cos)}&c=${encodeURIComponent(String(sl.id || 0))}`;
        this.updateLoadingBadge();
        fetchGlbCached(url).then(parseGlbScene).then(model => {
          if (this.destroyed || holder.token !== tk || holder.desiredCos !== sl.cos) {
            disposeTree(model);
            return;
          }
          this.replaceHolderModel(holder, model);
          holder.loadedCos = sl.cos;
          this.applyHolderFacial(holder);
          void this.playMotion(holder, holder.desiredMotion || 'm_standup_idle_1', String(sl.cos || '').startsWith('blue:') ? 'blue' : 'std');
          this.updateLoadingBadge();
          this.host.dataset.loadedActors = String(this.countReadyActors());
        }).catch(() => {
          if (holder.token === tk) { holder.loadedCos = ''; holder.failedCos = sl.cos || ''; this.updateLoadingBadge(); }
        });
      }
      holder.desiredMotion = sl.m || holder.desiredMotion || 'm_standup_idle_1';
      if (holder.loadedCos === sl.cos) void this.playMotion(holder, holder.desiredMotion || 'm_standup_idle_1', String(sl.cos || '').startsWith('blue:') ? 'blue' : 'std');
    }
    for (const [sk, h] of this.slots) {
      if (!seenSlots.has(sk)) { h.visible = false; h.root.visible = false; }
    }

    // Male partner (BlueMan)
    if (st.male?.v) {
      if (!this.maleHolder) this.maleHolder = newHolder('male', this.scene, 'blue');
      const mh = this.maleHolder;
      mh.visible = true;
      mh.root.visible = true;
      applyUnityTransform(mh.root, st.male.p, st.male.e, 1);
      const tex = Number(st.male.tex || 3) || 3;
      const prefabKey = st.male.prefab || '';
      const cosKey = `male:${tex}:${prefabKey}`;
      if (mh.desiredCos !== cosKey) {
        mh.desiredCos = cosKey;
        const tk = ++mh.token;
        mh.loadedCos = '';
        mh.failedCos = '';
        this.updateLoadingBadge();
        fetchGlbCached(`${this.apiBase}model3d?k=male&tex=${tex}&p=${encodeURIComponent(prefabKey)}`).then(parseGlbScene).then(model => {
          if (this.destroyed || mh.token !== tk || mh.desiredCos !== cosKey) { disposeTree(model); return; }
          this.replaceHolderModel(mh, model);
          mh.loadedCos = cosKey;
          void this.playMotion(mh, mh.desiredMotion || 'm_standup_idle_1', 'blue');
          this.updateLoadingBadge();
        }).catch(() => {
          if (mh.token === tk) { mh.failedCos = cosKey; this.updateLoadingBadge(); }
        });
      }
      mh.desiredMs = typeof st.male.ms === 'number' && st.male.ms > 0 ? st.male.ms : 1;
      if (mh.action) mh.action.setEffectiveTimeScale(mh.desiredMs);
      mh.desiredMotion = st.male.m || mh.desiredMotion || 'm_standup_idle_1';
      if (mh.loadedCos === cosKey) void this.playMotion(mh, mh.desiredMotion, 'blue');
    } else if (this.maleHolder) {
      this.maleHolder.visible = false;
      this.maleHolder.root.visible = false;
    }
    if (!this.roomGroup.children.length && !bgKey) this.bgImg.hidden = true;
    this.updateLoadingBadge();
    this.renderer.render(this.scene, this.camera);
    void seq;
  }

  private applyStoryCamera(st: CompactStage) {
    const cam = st.cam;
    const hasCam = cam?.p && cam.p.length >= 3 && (Math.abs(cam.p[0]) + Math.abs(cam.p[1]) + Math.abs(cam.p[2]) > 0.01 || (cam.f && cam.f !== 0));
    if (hasCam && cam) {
      applyUnityCamera(this.camera, cam);
      return;
    }
    // Auto frame visible characters
    const vis = [...this.slots.values()].filter(h => h.visible);
    if (vis.length) {
      let ax = 0, ay = 0, az = 0;
      for (const h of vis) { ax += h.root.position.x; ay += h.root.position.y; az += h.root.position.z; }
      ax /= vis.length; ay /= vis.length; az /= vis.length;
      this.camera.position.set(ax, ay + 1.35, az + 2.3);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(ax, ay + 1.15, az);
      this.camera.fov = 30;
      this.camera.updateProjectionMatrix();
      return;
    }
    applyUnityCamera(this.camera, { p: [0, 1.3, 2.4], e: [0, 0, 0], f: 30 });
  }

  private async loadRoom(roomId: string, _seq: number) {
    try {
      const buf = await fetchGlbCached(`${this.apiBase}model3d?k=room&u=${encodeURIComponent(roomId)}`);
      if (this.destroyed || this.currentRoom !== roomId) return;
      const roomScene = await parseGlbScene(buf);
      if (this.destroyed || this.currentRoom !== roomId) { disposeTree(roomScene); return; }
      this.clearRoom();
      this.roomGroup.add(roomScene);
      this.stage.dataset.roomLoaded = '1';
      this.bgImg.hidden = true;
      this.renderer.render(this.scene, this.camera);
    } catch {
      // 3D room unavailable -> fall back to 2D background texture if present
      if (this.bgImg.src) this.bgImg.hidden = false;
    }
  }

  private clearRoom() {
    while (this.roomGroup.children.length) {
      const c = this.roomGroup.children[0];
      this.roomGroup.remove(c);
      disposeTree(c);
    }
    this.stage.dataset.roomLoaded = '0';
  }

  private getOrCreateSlot(sk: string): SlotHolder {
    let h = this.slots.get(sk);
    if (!h) { h = newHolder(`slot:${sk}`, this.scene, 'std'); this.slots.set(sk, h); }
    return h;
  }

  private replaceHolderModel(h: SlotHolder, model: THREE.Group) {
    while (h.body.children.length) {
      const c = h.body.children[0];
      h.body.remove(c);
      disposeTree(c);
    }
    h.body.add(model);
    h.mixer = new THREE.AnimationMixer(model);
    h.action = null;
    h.playedMotion = '';
    h.morphMeshes = collectMorphMeshes(model);
  }

  private applyHolderFacial(h: SlotHolder) {
    if (!h.morphMeshes.length) return;
    if (String(h.desiredCos || h.loadedCos || '').startsWith('blue:')) return;
    const map = this.facialsMap.get(h.charId) || {};
    const w = map[h.facialName] || map[h.facialName.toLowerCase()] || map.normal;
    h.baseMorph = applyFacialWeights(h.morphMeshes, w);
  }

  private async playMotion(h: SlotHolder, motionName: string, rig: 'std' | 'blue') {
    if (!h.mixer) return;
    const want = motionName || 'm_standup_idle_1';
    if (h.playedMotion === `${want}@${rig}` && h.action && !h.motionPending) return;
    const tk = ++h.motionToken;
    const mixer = h.mixer;
    h.motionPending = true;
    this.updateLoadingBadge();
    let clip: THREE.AnimationClip | undefined;
    let actual = want;
    try {
      clip = await getAnimationClip(this.apiBase, h.body, want, rig);
    } catch {
      actual = 'm_standup_idle_1';
      try { clip = await getAnimationClip(this.apiBase, h.body, actual, rig); }
      catch {
        if (h.motionToken === tk) { h.motionPending = false; this.updateLoadingBadge(); }
        return;
      }
    }
    if (this.destroyed || h.mixer !== mixer || h.motionToken !== tk || (h.desiredMotion || 'm_standup_idle_1') !== want) {
      if (h.motionToken === tk) { h.motionPending = false; this.updateLoadingBadge(); }
      return;
    }
    const action = mixer.clipAction(clip);
    action.reset().setLoop(THREE.LoopRepeat, Infinity).fadeIn(0.15).play();
    if (h.action && h.action !== action) h.action.fadeOut(0.15);
    h.action = action;
    action.setEffectiveTimeScale(h.desiredMs || 1);
    h.playedMotion = `${actual}@${rig}`;
    h.motionPending = false;
    mixer.update(0.05);
    this.renderer.render(this.scene, this.camera);
    this.updateLoadingBadge();
  }

  private countReadyActors(): number {
    let n = 0;
    for (const h of this.slots.values()) if (h.visible && h.loadedCos) n++;
    return n;
  }

  private updateLoadingBadge() {
    const isLoading = (h: SlotHolder) => h.visible && ((!!h.desiredCos && h.loadedCos !== h.desiredCos && h.failedCos !== h.desiredCos) || h.motionPending);
    const loading = [...this.slots.values()].some(isLoading) || !!(this.maleHolder && isLoading(this.maleHolder));
    this.loadingBadge.hidden = !loading;
    this.loadingBadge.textContent = loading ? '正在加载 3D 角色模型…' : '';
  }

  private playVoice(vkey: string) {
    const seq = ++this.voiceSeq;
    this.voiceBadge.hidden = false;
    this.voiceBadge.dataset.tag = vkey;
    this.voiceBadge.textContent = `♪ ${vkey.split('/').pop() || 'voice'}`;
    this.voiceAudio.pause();
    if (!this.voiceEnabled) { if (this.autoPlay) this.scheduleAuto(); return; }
    this.resolveMedia('voice', vkey).then(res => {
      if (this.destroyed || seq !== this.voiceSeq) return;
      this.voiceAudio.src = this.asset(res.file);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => { if (this.autoPlay && seq === this.voiceSeq) this.scheduleAuto(); });
    }).catch(() => {
      this.voiceBadge.textContent = '♪ 语音暂缺';
      if (this.autoPlay && seq === this.voiceSeq) this.scheduleAuto();
    });
  }

  private playBgm(bgmName: string) {
    const seq = ++this.bgmSeq;
    const clean = String(bgmName || '').trim();
    if (!clean || /^(stop|off|end|none|bg|-)$/i.test(clean) || !this.bgmEnabled) {
      this.bgmAudio.pause();
      return;
    }
    this.resolveMedia('bgm', clean).then(res => {
      if (this.destroyed || seq !== this.bgmSeq) return;
      const url = this.asset(res.file);
      if (this.bgmAudio.dataset.url !== url) { this.bgmAudio.src = url; this.bgmAudio.dataset.url = url; }
      this.bgmAudio.play().catch(() => {});
    }).catch(() => { /* BGM 拉取失败静默跳过，不影响剧情 */ });
  }

  private replayVoice() {
    const nd = this.nodes[this.pos];
    if (!nd || nd[3] < 0 || !this.data?.voices?.[nd[3]]) return;
    this.playVoice(this.data.voices[nd[3]]);
  }

  private toggleFreeCamera() {
    this.freeCamera = !this.freeCamera;
    this.controls.enabled = this.freeCamera;
    this.camButton.textContent = this.freeCamera ? '锁定视角' : '自由视角';
    this.camButton.setAttribute('aria-pressed', String(this.freeCamera));
    if (this.freeCamera) {
      this.controls.target.set(0, 1.2, 0);
      this.controls.update();
    } else {
      const node = this.nodes[this.pos];
      const st = this.stages[Number(node?.[4]) || 0];
      if (st) this.applyStoryCamera(st);
    }
  }

  toggleBacklog(force?: boolean) {
    const show = force === undefined ? this.backlogOverlay.hidden : force;
    if (show) {
      this.backlogList.replaceChildren();
      for (const item of this.backlog) {
        const row = el('div', 'dtk-backlog-row');
        row.append(el('strong', 'dtk-backlog-speaker', item.s), el('div', 'dtk-backlog-text', item.t));
        this.backlogList.append(row);
      }
      this.backlogOverlay.hidden = false;
      this.backlogList.scrollTop = this.backlogList.scrollHeight;
    } else {
      this.backlogOverlay.hidden = true;
    }
  }

  toggleAuto(force?: boolean) {
    this.autoPlay = force === undefined ? !this.autoPlay : force;
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.autoButton.classList.toggle('is-on', this.autoPlay);
    this.autoButton.textContent = this.autoPlay ? '自动中' : '自动';
    if (!this.autoPlay) this.clearAutoTimer();
    else if (!this.typing) this.scheduleAuto();
  }

  toggleVoice() {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = this.voiceEnabled ? '语音:开' : '语音:关';
    this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
    if (!this.voiceEnabled) this.voiceAudio.pause();
  }

  toggleBgm() {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = this.bgmEnabled ? 'BGM:开' : 'BGM:关';
    this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
    if (!this.bgmEnabled) this.bgmAudio.pause();
    else if (this.currentBgm) this.playBgm(this.currentBgm);
  }

  private clearAutoTimer() { if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; } }

  private scheduleAuto(delayMs?: number) {
    this.clearAutoTimer();
    const base = Math.min(7000, Math.max(1800, this.fullText.length * 95));
    this.autoTimer = setTimeout(() => {
      if (this.destroyed || !this.autoPlay || this.typing) return;
      if (!this.voiceAudio.paused && delayMs === undefined) { this.scheduleAuto(600); return; }
      this.next();
    }, delayMs ?? base);
  }

  private showEnd() {
    this.endOverlay.hidden = false;
    this.voiceAudio.pause();
    this.clearAutoTimer();
  }

  private startTypewriter(text: string) {
    if (this.typeTimer) clearInterval(this.typeTimer);
    this.typing = true;
    this.textEl.textContent = '';
    this.hintEl.style.opacity = '0.25';
    if (!text) { this.finishTypewriter(); return; }
    let idx = 0;
    const step = Math.max(1, Math.round(text.length / 90));
    this.typeTimer = setInterval(() => {
      idx = Math.min(text.length, idx + step);
      this.textEl.textContent = text.slice(0, idx);
      if (idx >= text.length) this.finishTypewriter();
    }, 20);
  }

  private finishTypewriter() {
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typing = false;
    this.textEl.textContent = this.fullText;
    this.hintEl.style.opacity = '1';
    if (this.autoPlay) this.scheduleAuto();
  }

  private onStageTap() {
    if (this.typing) { this.finishTypewriter(); return; }
    this.next();
  }

  next() {
    if (!this.nodes.length) return;
    if (this.typing) { this.finishTypewriter(); return; }
    this.renderNode(this.pos + 1, true);
  }

  previous() {
    if (this.history.length) { this.renderNode(this.history.pop()!, false); return; }
    this.renderNode(Math.max(0, this.pos - 1), false);
  }

  restart() {
    this.history = [];
    this.currentBgm = '';
    this.bgmAudio.pause();
    this.renderNode(0, false);
  }

  fail(error: Error) {
    const p = el('p', 'dtk-error', error?.message || String(error));
    p.setAttribute('role', 'alert');
    this.host.prepend(p);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearAutoTimer();
    if (this.typeTimer) clearInterval(this.typeTimer);
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.src = '';
    this.bgmAudio.src = '';
    this.controls.dispose();
    for (const h of this.slots.values()) disposeTree(h.root);
    if (this.maleHolder) disposeTree(this.maleHolder.root);
    this.clearRoom();
    try { this.renderer.dispose(); } catch { /* ignore */ }
    this.renderer.domElement.remove();
    this.controlsBar.destroy();
    this.events.abort();
  }
}
