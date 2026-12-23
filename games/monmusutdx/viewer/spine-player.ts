import * as PIXI from 'pixi.js';
import { Spine } from 'pixi-spine';
import '@pixi/unsafe-eval';

export class Player {
  container: any;
  app: any = null;
  spine: any = null;
  model: any = null;
  generation = 0;
  observer: any;
  animation: string | null = null;
  loop = true;
  url: string | null = null;
  viewScale = 1;
  viewX = 0;
  viewY = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
  }

  async load(model: any, options: any = {}) {
    const generation = ++this.generation;
    this.dispose();
    this.model = model;
    PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });
    const relative = options.assetRoot
      ? options.assetRoot + model.file.split('/').map(encodeURIComponent).join('/')
      : model.file;
    const url = new URL(relative, location.href).href;
    const data = await PIXI.Assets.load(url);
    if (generation !== this.generation || !this.container.isConnected) return;
    this.url = url;
    this.spine = new Spine(data.spineData);
    this.app = new PIXI.Application({
      backgroundAlpha: 0, antialias: true, autoDensity: true,
      resolution: Math.min(devicePixelRatio || 1, 2)
    });
    this.container.replaceChildren(this.app.view);
    this.app.stage.addChild(this.spine);
    this.setAnimation(options.animation || model.defaultAnimation || model.animations?.[0], options.loop !== false);
  }

  setAnimation(name: string, loop = true) {
    if (!this.spine) return;
    const animations: string[] = this.model?.animations || [];
    const resolved = animations.includes(name) ? name
      : animations.includes('Wait') ? 'Wait' : animations[0];
    if (!resolved) return;
    if (this.animation !== resolved || this.loop !== loop) {
      this.spine.state.setAnimation(0, resolved, loop);
      this.spine.update(0);
      this.animation = resolved;
      this.loop = loop;
    }
    this.fit();
  }

  fit() {
    if (!this.app || !this.spine) return;
    const { width, height } = this.container.getBoundingClientRect();
    if (!width || !height) return;
    this.app.renderer.resize(width, height);
    const bounds = this.spine.getLocalBounds();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    const cg = this.model?.kind === 'cg';
    const base = cg
      ? Math.max(width / bounds.width, height / bounds.height)
      : Math.min(width / bounds.width, height / bounds.height) * 0.96;
    const scale = base * this.viewScale;
    const offsetX = cg ? 0 : this.viewX * width / 1920;
    const offsetY = cg ? 0 : this.viewY * height / 1080;
    this.spine.scale.set(scale);
    this.spine.position.set(
      width / 2 - (bounds.x + bounds.width / 2) * scale + offsetX,
      height / 2 - (bounds.y + bounds.height / 2) * scale + offsetY
    );
  }

  setViewTransform(scale = 1, x = 0, y = 0) {
    this.viewScale = scale > 0 ? scale : 1;
    this.viewX = x;
    this.viewY = y;
    this.fit();
  }

  dispose() {
    if (this.url) {
      PIXI.Assets.unload(this.url).catch(() => {});
      this.url = null;
    }
    this.app?.destroy(true, { children: true, texture: false, baseTexture: false });
    this.app = null;
    this.spine = null;
    this.animation = null;
  }

  destroy() {
    this.generation++;
    this.observer.disconnect();
    this.dispose();
    this.container.replaceChildren();
  }
}
