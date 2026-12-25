import * as PIXI from 'pixi.js';
import '@pixi/unsafe-eval';

export interface MotionInfo {
  label: string;
  group: string;
  index: number;
  file?: string;
}
export interface ExpressionInfo {
  name: string;
  label: string;
  index: number;
}

const hasCore = () => {
  try { return Boolean((window as any).Live2DCubismCore?.Version?.csmGetVersion?.()); } catch { return false; }
};

let coreLoading: Promise<void> | null = null;
export function loadCore(url: string): Promise<void> {
  if (coreLoading) return coreLoading;
  if (hasCore()) return Promise.resolve();
  coreLoading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url; script.async = true;
    const timeout = setTimeout(() => fail(new Error('Live2D 运行库加载超时。')), 30000);
    function fail(error: Error) { clearTimeout(timeout); script.remove(); coreLoading = null; reject(error); }
    script.onerror = () => fail(new Error('Live2D 运行库加载失败。'));
    script.onload = () => {
      const ready = () => {
        if (!script.isConnected) return;
        if (hasCore()) { clearTimeout(timeout); resolve(); return; }
        setTimeout(ready, 25);
      };
      ready();
    };
    document.head.append(script);
  });
  return coreLoading;
}

let runtimeLoading: Promise<typeof import('pixi-live2d-display-advanced/cubism4')> | null = null;
export async function loadCubismRuntime() {
  runtimeLoading ||= import('pixi-live2d-display-advanced/cubism4');
  const mod = await runtimeLoading;
  mod.Live2DModel.registerTicker(PIXI.Ticker);
  return mod;
}

export function encPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

export function apiResolveUrl(assetRoot: string, kind: string, key: string): string {
  const base = new URL(assetRoot || 'library/', location.href);
  const u = new URL('../api/media-resolve', base);
  u.searchParams.set('k', kind);
  u.searchParams.set('u', key);
  return u.href;
}

export async function resolveModelUrl(assetRoot: string, model: { file?: string; prefabKey?: string; url?: string }): Promise<{ url: string; data: any }> {
  const root = new URL(assetRoot || 'library/', location.href);
  let file = model.file || model.url || '';
  let motions: MotionInfo[] | null = null;
  let expressions: ExpressionInfo[] | null = null;
  if ((!file || !file.includes('.model3.json')) && model.prefabKey) {
    const res = await fetch(apiResolveUrl(assetRoot, 'l2d', model.prefabKey));
    const body = await res.json();
    if (!res.ok || !body.ok) throw new Error(body.error || 'Live2D 素材获取失败');
    file = body.file;
    motions = body.motions || null;
    expressions = body.expressions || null;
  }
  if (!file) throw new Error('该 Live2D 尚未指定模型文件');
  const url = new URL(encPath(file), root).href;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`模型配置读取失败 (${resp.status})`);
  const data = await resp.json();
  if (motions && data.SiprjMotions === undefined) data.SiprjMotions = motions;
  if (expressions && data.SiprjExpressions === undefined) data.SiprjExpressions = expressions;
  return { url, data };
}

interface ParamTween { from: number; to: number; start: number; dur: number }

export class L2DInstance {
  holder: PIXI.Container;
  display: any = null;
  motions: MotionInfo[] = [];
  expressions: ExpressionInfo[] = [];
  animations: string[] = [];
  nativeW = 1000;
  nativeH = 1000;
  lipSyncEnabled = false;
  mouthOpen = 0;
  paramOverrides = new Map<string, number>();
  paramTweens = new Map<string, ParamTween>();
  private hookAttached = false;
  private destroyed = false;

  constructor(parent: PIXI.Container) {
    this.holder = new PIXI.Container();
    parent.addChild(this.holder);
  }

  async init(assetRoot: string, model: { file?: string; prefabKey?: string }, onMotionPreload = 'ALL') {
    const { url, data } = await resolveModelUrl(assetRoot, model);
    await loadCore(new URL('../vendor/live2dcubismcore.min.js', new URL(assetRoot || 'library/', location.href)).href);
    const { Live2DModel } = await loadCubismRuntime();
    if (this.destroyed) throw new Error('模型加载已取消');
    const display = await Live2DModel.from(url, {
      autoInteract: false, autoUpdate: true, motionPreload: onMotionPreload,
      idleMotionGroup: '', preserveExpression: true,
    } as any);
    if (this.destroyed) { try { display.destroy({ children: true }); } catch { /* ignore */ } throw new Error('模型加载已取消'); }
    this.display = display;
    this.holder.addChild(display);

    const motions: MotionInfo[] = Array.isArray(data.SiprjMotions) && data.SiprjMotions.length
      ? data.SiprjMotions
      : Object.entries(data.FileReferences?.Motions || {}).flatMap(([grp, arr]: [string, any]) =>
          (arr || []).map((m: any, i: number) => ({ label: m.label || `${grp || 'motion'}_${i + 1}`, group: grp, index: m.index ?? i })));
    this.motions = motions;
    this.animations = motions.map((m: MotionInfo) => m.label);
    this.expressions = Array.isArray(data.SiprjExpressions) ? data.SiprjExpressions : [];

    const localBounds = display.getLocalBounds();
    if (localBounds && localBounds.width > 0 && localBounds.height > 0) {
      this.nativeW = localBounds.width;
      this.nativeH = localBounds.height;
      display.pivot.set(localBounds.x + localBounds.width / 2, localBounds.y + localBounds.height / 2);
    } else {
      const sz = display.internalModel;
      this.nativeW = sz.width || 1000;
      this.nativeH = sz.height || 1000;
    }
    for (const tex of display.textures || []) {
      if (tex?.baseTexture) tex.baseTexture.scaleMode = PIXI.SCALE_MODES.LINEAR;
    }

    const core: any = display.internalModel;
    if (!this.hookAttached && core?.on) {
      this.hookAttached = true;
      core.on('beforeModelUpdate', () => {
        if (this.destroyed || !this.display) return;
        const c = this.display.internalModel.coreModel;
        if (!c) return;
        const now = performance.now() / 1000;
        for (const [name, tw] of this.paramTweens) {
          const t = tw.dur <= 0 ? 1 : Math.min(1, (now - tw.start) / tw.dur);
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          const val = tw.from + (tw.to - tw.from) * eased;
          this.paramOverrides.set(name, val);
          try { c.setParameterValueById(name, val); } catch { /* param missing */ }
          if (t >= 1) this.paramTweens.delete(name);
        }
        for (const [name, val] of this.paramOverrides) {
          if (!this.paramTweens.has(name)) {
            try { c.setParameterValueById(name, val); } catch { /* ignore */ }
          }
        }
        if (this.lipSyncEnabled && this.mouthOpen > 0.01 && !this.paramOverrides.has('ParamMouthOpenY')) {
          try {
            const cur = c.getParameterValueById('ParamMouthOpenY') || 0;
            c.setParameterValueById('ParamMouthOpenY', Math.min(1, Math.max(cur, this.mouthOpen)));
          } catch { /* ignore */ }
        }
      });
    }
    // Start default idle motion immediately.
    const def = this.motions.find(m => /idle|wait/i.test(m.label)) || this.motions[0];
    if (def) this.playMotion(def, true);
    return this;
  }

  async playMotion(mOrLabel: MotionInfo | string, loop = true, priority = 2) {
    if (!this.display || !this.motions.length) return false;
    const m = typeof mOrLabel === 'string'
      ? (this.motions.find(x => x.label === mOrLabel) || this.motions.find(x => x.label.includes(mOrLabel)) || this.motions[0])
      : mOrLabel;
    if (!m) return false;
    try {
      const mm = this.display.internalModel.motionManager;
      const loaded = await mm.loadMotion(m.group || '', m.index);
      if (loaded && this.display) {
        loaded.setIsLoop(loop);
        await mm.startMotion(m.group || '', m.index, priority, { sound: false });
        return true;
      }
    } catch { /* fallback */ }
    try { await this.display.motion(m.group || '', m.index, priority); return true; } catch { return false; }
  }

  async setExpressionIndex(idx0: number) {
    if (!this.display) return;
    const list = this.expressions.length ? this.expressions : [];
    const item = list[Math.max(0, Math.min(list.length - 1, idx0))];
    try {
      if (item) await this.display.internalModel.expressionManager.setExpression(item.index);
      else if (list.length === 0) await this.display.internalModel.expressionManager.setExpression(Math.max(0, idx0));
    } catch { /* ignore */ }
  }

  async setExpression(value: number | string) {
    if (!this.display) return;
    if (typeof value === 'number') { await this.setExpressionIndex(Math.max(0, value - 1)); return; }
    const key = value.trim().toLowerCase();
    const found = this.expressions.find(e => e.label.toLowerCase() === key || e.name.toLowerCase() === key)
      || this.expressions.find(e => e.label.toLowerCase().includes(key));
    if (found) await this.setExpressionIndex(found.index);
  }

  paramMethod(method: string, params: Record<string, string>) {
    if (!this.display) return;
    const name = params.name || '';
    const dur = Math.max(0, Number(params.duration) || 0);
    const now = performance.now() / 1000;
    const core = this.display.internalModel.coreModel;
    if (method === 'unsetParam') {
      if (!name || name === '*' || name === 'all') { this.paramOverrides.clear(); this.paramTweens.clear(); return; }
      for (const k of this.paramOverrides.keys()) if (k === name || k.startsWith(`${name}_`) || k.startsWith(name)) {
        this.paramOverrides.delete(k); this.paramTweens.delete(k);
      }
      return;
    }
    if (!name) return;
    const value = Number(params.value) || 0;
    const cur = this.paramOverrides.has(name) ? this.paramOverrides.get(name)! : (() => { try { return core.getParameterValueById(name) || 0; } catch { return 0; } })();
    let to = value;
    if (method === 'addParam') to = cur + value;
    else if (method === 'mulParam') to = cur * (value || 1);
    if (dur <= 0.01) {
      this.paramTweens.delete(name);
      this.paramOverrides.set(name, to);
      try { core.setParameterValueById(name, to); } catch { /* ignore */ }
    } else {
      this.paramTweens.set(name, { from: cur, to, start: now, dur });
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.holder.removeFromParent(); } catch { /* ignore */ }
    try {
      this.display?.internalModel?.motionManager?.stopAllMotions?.();
      this.holder.destroy({ children: true });
    } catch { /* ignore */ }
    this.display = null;
    this.paramOverrides.clear();
    this.paramTweens.clear();
  }
}

function syncMotionCatalog(model: any, inst: L2DInstance, preferred: string | undefined, selectIds: string[]): string {
  model.motions = inst.motions;
  model.expressions = inst.expressions;
  model.animations = inst.animations;
  const defaultMotion = inst.motions.find(m => /idle|wait/i.test(m.label)) || inst.motions[0];
  if (!model.defaultAnimation || !inst.motions.some(m => m.label === model.defaultAnimation)) {
    model.defaultAnimation = defaultMotion?.label || '';
  }
  for (const selId of selectIds) {
    const sel = document.getElementById(selId) as HTMLSelectElement | null;
    if (!sel || !inst.animations.length) continue;
    if (sel.closest('#motion-dialog:not([open])') || sel.closest('#inline-motion-preview[hidden]')) continue;
    const prev = sel.value;
    sel.replaceChildren();
    for (const name of inst.animations) { const o = document.createElement('option'); o.value = name; o.textContent = name; sel.append(o); }
    sel.disabled = false;
    sel.value = inst.animations.includes(prev) ? prev : (defaultMotion?.label || inst.animations[0]);
    model.defaultAnimation = sel.value;
  }
  return preferred || model.defaultAnimation || defaultMotion?.label || inst.animations[0] || '';
}

export class Player {
  container: HTMLElement;
  app: any = null;
  inst: L2DInstance | null = null;
  model: any = null;
  private observer: ResizeObserver;
  private generation = 0;
  private resizeHandler: () => void;

  constructor(container: HTMLElement) {
    this.container = container;
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
    this.resizeHandler = () => this.fit();
    window.addEventListener('resize', this.resizeHandler);
  }

  async load(model: any, options: { animation?: string; assetRoot?: string; fit?: 'contain' | 'cover' } = {}) {
    const gen = ++this.generation;
    this.disposeModel();
    this.model = model;
    const assetRoot = options.assetRoot || 'library/';
    this.app = new PIXI.Application({ backgroundAlpha: 0, antialias: true, preserveDrawingBuffer: true, autoDensity: true, resolution: Math.min(window.devicePixelRatio || 1, 2) });
    Object.assign(this.app.view.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', display: 'block' });
    this.container.replaceChildren(this.app.view);

    const holder = new PIXI.Container();
    this.app.stage.addChild(holder);
    const inst = new L2DInstance(holder);
    this.inst = inst;
    await inst.init(assetRoot, model, 'NONE');
    if (gen !== this.generation || !this.container.isConnected) { this.disposeModel(); return; }

    const selectIds = this.container.closest('#motion-dialog')
      ? ['animation-select']
      : this.container.closest('#inline-motion-preview') ? ['inline-animation-select'] : [];
    const anim = syncMotionCatalog(model, inst, options.animation, selectIds);
    const useLabel = typeof anim === 'string' && (inst.motions.find(m => m.label === anim)) ? anim : undefined;
    const target = useLabel ? inst.motions.find(m => m.label === useLabel)! : (inst.motions.find(m => /loop|idle|wait/i.test(m.label)) || inst.motions[0]);
    if (target) {
      const isOneShot = /finish(?!.*loop)|start|begin/i.test(target.label) && !/loop|idle/i.test(target.label);
      await inst.playMotion(target, !isOneShot, 2);
    }
    this.fit();
  }

  async setAnimation(name: string, loop?: boolean) {
    if (!this.inst) return;
    const m = this.inst.motions.find(x => x.label === name) || this.inst.motions.find(x => x.label.includes(name));
    if (!m) return;
    const isOneShot = /finish(?!.*loop)/i.test(m.label) && !m.label.includes('loop');
    await this.inst.playMotion(m, loop ?? !isOneShot, 3);
  }

  async setExpression(value: number | string) {
    if (this.inst) await this.inst.setExpression(value);
  }

  fit() {
    if (!this.app || !this.inst || !this.inst.display) return;
    const rect = this.container.getBoundingClientRect();
    const w = rect.width || this.container.clientWidth || 600;
    const h = rect.height || this.container.clientHeight || 700;
    this.app.renderer.resize(w, h);
    const scale = Math.min(w / this.inst.nativeW, h / this.inst.nativeH) * 0.92;
    this.inst.display.scale.set(scale);
    this.inst.display.position.set(w / 2, h / 2);
  }

  disposeModel() {
    this.inst?.destroy();
    this.inst = null;
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: true, baseTexture: true }); } catch { /* ignore */ }
      this.app = null;
    }
  }

  destroy() {
    this.generation++;
    this.observer.disconnect();
    window.removeEventListener('resize', this.resizeHandler);
    this.disposeModel();
    this.container.replaceChildren();
  }
}
