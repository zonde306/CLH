import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { Spine } from '@esotericsoftware/spine-pixi-v7';

function assetUrl(root: string, file: string) {
  const base = root.endsWith('/') ? root : root + '/';
  return new URL(base + file.split('/').map(encodeURIComponent).join('/'), location.href).href;
}

export class Player {
  declare container: any;
  declare app: any;
  declare spine: any;
  declare model: any;
  declare observer: any;
  declare generation: number;
  declare currentAnimation: string;

  constructor(container: any) {
    this.container = container;
    this.generation = 0;
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
  }

  async load(model: any, options: any = {}) {
    try { return await this.loadModel(model, options); }
    catch (error) { console.error('rlyeh spine load failed', error); throw error; }
  }

  async loadModel(model: any, options: any = {}) {
    const generation = ++this.generation;
    this.disposeApp();
    this.model = model;
    const root = options.assetRoot || 'library/';
    const skelUrl = assetUrl(root, model.file);
    const atlasFile = model.atlas || model.file.replace(/\.(?:skel|json)$/i, '.atlas');
    const atlasUrl = assetUrl(root, atlasFile);
    await Promise.all([PIXI.Assets.load(skelUrl), PIXI.Assets.load(atlasUrl)]);
    if (generation !== this.generation || !this.container.isConnected) return;
    this.app = new PIXI.Application({ backgroundAlpha: 0, antialias: true, autoDensity: true, resolution: Math.min(devicePixelRatio || 1, 2) });
    this.container.replaceChildren(this.app.view);
    this.spine = Spine.from({ skeleton: skelUrl, atlas: atlasUrl });
    this.app.stage.addChild(this.spine);
    this.setAnimation(options.animation || model.defaultAnimation || '', options.loop ?? true);
    this.fit();
  }

  setAnimation(name: string, loop = true) {
    if (!this.spine) return;
    const names: string[] = (this.spine.skeleton?.data?.animations || []).map((animation: any) => animation.name);
    const resolved = names.includes(name) ? name : names.find(item => /^wait/i.test(item)) || names[0];
    if (!resolved) return;
    this.currentAnimation = resolved;
    this.spine.state.setAnimation(0, resolved, loop);
    this.spine.update(0);
  }

  fit() {
    if (!this.app || !this.spine) return;
    const { width, height } = this.container.getBoundingClientRect();
    if (!width || !height) return;
    this.app.renderer.resize(width, height);
    const bounds = this.spine.getLocalBounds();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    if (this.model?.kind === 'stage') {
      const sx = width / bounds.width;
      const sy = height / bounds.height;
      this.spine.scale.set(sx, sy);
      this.spine.position.set(-bounds.x * sx, -bounds.y * sy);
      return;
    }
    const scale = Math.min(width / bounds.width, height / bounds.height) * 0.96;
    this.spine.scale.set(scale);
    this.spine.position.set(width / 2 - (bounds.x + bounds.width / 2) * scale, height / 2 - (bounds.y + bounds.height / 2) * scale);
  }

  disposeApp() {
    if (this.app) {
      this.app.destroy(true, { children: true, texture: false, baseTexture: false });
      this.app = null;
    }
    this.spine = null;
  }

  destroy() {
    this.generation += 1;
    this.observer.disconnect();
    this.disposeApp();
    this.container.replaceChildren();
  }
}
