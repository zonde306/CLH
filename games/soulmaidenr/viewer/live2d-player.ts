import * as PIXI from 'pixi.js';
import '@pixi/unsafe-eval';

export interface L2DMotionInfo {
  label: string;
  group: string;
  index: number;
}

export interface L2DInitOptions {
  model3Url: string;
  coreUrl: string;
  motions?: L2DMotionInfo[];
}

const hasCore = (): boolean => {
  try {
    return Boolean(window.Live2DCubismCore?.Version?.csmGetVersion?.());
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
    const timeout = setTimeout(() => fail(new Error('Live2D Cubism Core 加载超时')), 30000);
    function fail(error: Error) {
      clearTimeout(timeout);
      script.remove();
      coreLoading = null;
      reject(error);
    }
    script.onerror = () => fail(new Error('Live2D Cubism Core 加载失败'));
    script.onload = () => {
      const poll = () => {
        if (!script.isConnected) return;
        if (hasCore()) { clearTimeout(timeout); resolve(); return; }
        setTimeout(poll, 25);
      };
      poll();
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

    if (opts.motions?.length) {
      this.motions = opts.motions;
    } else {
      const fileRefs = (data as { FileReferences?: { Motions?: Record<string, Array<unknown>> } }).FileReferences || {};
      const groups = fileRefs.Motions || {};
      for (const [grp, arr] of Object.entries(groups)) {
        (arr || []).forEach((_m, i) => {
          this.motions.push({ label: arr.length > 1 ? `${grp}_${i + 1}` : grp, group: grp, index: i });
        });
      }
    }
    if (!this.motions.length) this.motions.push({ label: 'idle', group: '', index: 0 });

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
    const b = this.display.getLocalBounds();
    if (b && b.width > 1 && b.height > 1) {
      this.nativeW = b.width;
      this.nativeH = b.height;
      this.display.pivot.set(0, 0);
    }
  }

  findMotion(label: string): L2DMotionInfo | undefined {
    return this.motions.find(m => m.label === label)
      || this.motions.find(m => m.group === label)
      || this.motions.find(m => m.label.toLowerCase() === label.toLowerCase())
      || this.motions.find(m => m.label.includes(label) || m.group.includes(label));
  }

  async playMotion(label: string, loop = true, priority = 3): Promise<boolean> {
    if (!this.display) return false;
    const m = this.findMotion(label) || this.motions[0];
    if (!m) return false;
    const mm = this.display.internalModel?.motionManager;
    if (mm) {
      try {
        const loaded = await mm.loadMotion(m.group || '', m.index);
        if (this.destroyed || !this.display) return false;
        if (loaded && typeof loaded.setIsLoop === 'function') loaded.setIsLoop(loop);
        try { mm.stopAllMotions(); } catch { /* ignore */ }
        void mm.startMotion(m.group || '', m.index, priority, { sound: false })?.catch?.(() => {});
        setTimeout(() => { if (!this.destroyed) this.refreshNativeSize(); }, 120);
        return true;
      } catch { /* fallback below */ }
      try {
        void Promise.resolve(this.display.motion(m.group || '', m.index, priority)).catch(() => {});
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
