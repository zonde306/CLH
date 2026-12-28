import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';

export interface L2DMotionInfo {
  label: string;
  group: string;
  index: number;
}

export interface L2DInitOptions {
  model3Url: string;
  coreUrl: string;
}

const hasCore = (): boolean => {
  try {
    return Boolean((window as any).Live2DCubismCore?.Version?.csmGetVersion?.());
  } catch { return false; }
};

let coreLoading: Promise<void> | null = null;
export function loadCore(url: string): Promise<void> {
  if (coreLoading) return coreLoading;
  if (hasCore()) return Promise.resolve();
  coreLoading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    const timeout = window.setTimeout(() => fail(new Error('Live2D Cubism Core 加载超时')), 30000);
    function fail(error: Error) {
      window.clearTimeout(timeout);
      script.remove();
      coreLoading = null;
      reject(error);
    }
    script.onerror = () => fail(new Error('Live2D Cubism Core 加载失败'));
    script.onload = () => {
      const poll = () => {
        if (!script.isConnected) return;
        if (hasCore()) { window.clearTimeout(timeout); resolve(); return; }
        window.setTimeout(poll, 25);
      };
      poll();
    };
    document.head.append(script);
  });
  return coreLoading;
}

let runtimeLoading: Promise<typeof import('pixi-live2d-display-advanced/cubism4')> | null = null;
async function loadCubismRuntime() {
  runtimeLoading ||= import('pixi-live2d-display-advanced/cubism4');
  const mod = await runtimeLoading;
  mod.Live2DModel.registerTicker(PIXI.Ticker);
  return mod;
}

export function coreUrlForAssetRoot(assetRoot: string): string {
  const base = new URL(assetRoot || 'library/', location.href);
  return new URL('../vendor/live2dcubismcore.min.js', base).href;
}

export class L2DInstance {
  holder: PIXI.Container;
  display: any = null;
  motions: L2DMotionInfo[] = [];
  nativeW = 1000;
  nativeH = 1000;
  private destroyed = false;

  constructor(parent: PIXI.Container) {
    this.holder = new PIXI.Container();
    parent.addChild(this.holder);
  }

  async init(opts: L2DInitOptions): Promise<void> {
    await loadCore(opts.coreUrl);
    const { Live2DModel } = await loadCubismRuntime();
    if (this.destroyed) throw new Error('Live2D 模型加载已取消');

    const dataResp = await fetch(opts.model3Url);
    if (!dataResp.ok) throw new Error(`model3.json 读取失败 (${dataResp.status})`);
    const data = await dataResp.json();

    const display = await Live2DModel.from(opts.model3Url, {
      autoInteract: false,
      autoUpdate: true,
      idleMotionGroup: '',
    });
    if (this.destroyed) {
      try { display.destroy({ children: true }); } catch { /* ignore */ }
      throw new Error('Live2D 模型加载已取消');
    }
    this.display = display;
    this.holder.addChild(display);

    const fileRefs = (data as { FileReferences?: { Motions?: Record<string, Array<unknown>> } }).FileReferences || {};
    for (const [grp, arr] of Object.entries(fileRefs.Motions || {})) {
      (arr || []).forEach((_m, i) => {
        this.motions.push({ label: arr.length > 1 ? `${grp}_${i + 1}` : grp, group: grp, index: i });
      });
    }
    if (!this.motions.length) this.motions.push({ label: '1', group: '1', index: 0 });
    this.refreshNativeSize();

    for (const tex of display.textures || []) {
      if (tex?.baseTexture) tex.baseTexture.scaleMode = PIXI.SCALE_MODES.LINEAR;
    }
  }

  get animations(): string[] {
    return this.motions.map(m => m.label);
  }

  refreshNativeSize(): void {
    if (!this.display) return;
    const bounds = this.display.getLocalBounds();
    if (bounds && bounds.width > 1 && bounds.height > 1) {
      this.nativeW = bounds.width;
      this.nativeH = bounds.height;
    }
  }

  findMotion(label: string): L2DMotionInfo | undefined {
    const key = String(label ?? '');
    return this.motions.find(m => m.label === key)
      || this.motions.find(m => m.group === key)
      || this.motions.find(m => m.label.toLowerCase() === key.toLowerCase())
      || this.motions.find(m => m.label.includes(key) || m.group.includes(key));
  }

  async playMotion(label: string, loop = true, priority = 3): Promise<boolean> {
    if (!this.display) return false;
    const motion = this.findMotion(label) || this.motions[0];
    if (!motion) return false;
    const manager = this.display.internalModel?.motionManager;
    if (manager) {
      try {
        const loaded = await manager.loadMotion(motion.group || '', motion.index);
        if (this.destroyed || !this.display) return false;
        if (loaded && typeof loaded.setIsLoop === 'function') loaded.setIsLoop(loop);
        try { manager.stopAllMotions(); } catch { /* ignore */ }
        void manager.startMotion(motion.group || '', motion.index, priority, { sound: false })?.catch?.(() => {});
        window.setTimeout(() => { if (!this.destroyed) this.refreshNativeSize(); }, 120);
        return true;
      } catch { /* fall back to the public helper */ }
      try {
        void Promise.resolve(this.display.motion(motion.group || '', motion.index, priority)).catch(() => {});
        return true;
      } catch { return false; }
    }
    return false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.display?.internalModel?.motionManager?.stopAllMotions?.(); } catch { /* ignore */ }
    try { this.display?.destroy({ children: true }); } catch { /* ignore */ }
    this.display = null;
    try { this.holder.destroy({ children: false }); } catch { /* ignore */ }
  }
}
