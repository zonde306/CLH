import * as PIXI from 'pixi.js';
import { Spine } from 'pixi-spine';
import '@pixi/unsafe-eval';

const asset = (file: string) => 'library/' + file.split('/').map(encodeURIComponent).join('/');

const assetLeases = new Map<string, any>();
async function leaseAsset(url: string) {
  let lease = assetLeases.get(url);
  if (lease?.unloading) { await lease.unloading; lease = assetLeases.get(url); }
  if (!lease) { lease = { url, users: 0, loading: PIXI.Assets.load(url) }; assetLeases.set(url, lease); }
  lease.users += 1;
  return lease;
}
function releaseAsset(lease: any) {
  if (!lease) return;
  lease.users -= 1;
  lease.loading.then(() => {
    if (lease.users || assetLeases.get(lease.url) !== lease || lease.unloading) return;
    lease.unloading = PIXI.Assets.unload(lease.url).catch(() => {}).finally(() => {
      if (assetLeases.get(lease.url) === lease) assetLeases.delete(lease.url);
    });
  }).catch(() => { if (!lease.users && assetLeases.get(lease.url) === lease) assetLeases.delete(lease.url); });
}

export class Player {
  container: HTMLElement;
  generation = 0;
  observer: ResizeObserver;
  model: any = null;
  pendingPlayback: any = null;
  leases: any[] | null = null;
  app: any = null;
  spine: any = null;
  scene: any = null;
  animation: string | null = null;
  loop: boolean | null = null;
  animationToken: any = null;

  constructor(container: HTMLElement) {
    this.container = container;
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
  }

  async load(model: any, options: any = {}) {
    try { return await this.loadModel(model, options); }
    catch (error: any) {
      console.error('[maokarinx spine]', error);
      throw error;
    }
  }

  async loadModel(model: any, options: any = {}) {
    const generation = ++this.generation;
    this.disposeApp();
    this.model = model;
    this.pendingPlayback = { name: options.animation || model.defaultAnimation || 'animation01', loop: options.loop ?? true, token: options.token ?? null };
    PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });
    const file = options.assetRoot ? options.assetRoot + model.file.split('/').map(encodeURIComponent).join('/') : asset(model.file);
    const lease = await leaseAsset(new URL(file, location.href).href);
    if (generation !== this.generation) { releaseAsset(lease); return; }
    this.leases = [lease];
    const data: any = await lease.loading;
    if (generation !== this.generation || !this.container.isConnected) return;
    this.app = new PIXI.Application({ backgroundAlpha: 0, antialias: true, autoDensity: true, resolution: Math.min(devicePixelRatio, 2) });
    this.container.replaceChildren(this.app.view);
    this.spine = new Spine(data.spineData);
    this.scene = this.spine;
    this.app.stage.addChild(this.scene);
    const playback = this.pendingPlayback;
    this.setAnimation(playback.name, playback.loop, playback.token);
    this.fit();
  }

  setAnimation(name: string, loop = true, token: any = null) {
    this.pendingPlayback = { name, loop, token };
    if (!this.spine) return;
    const names: string[] = this.model?.animations || [];
    const resolved = names.includes(name) ? name : names.includes('animation01') ? 'animation01' : names[0];
    if (resolved && (this.animation !== resolved || this.loop !== loop || this.animationToken !== token)) {
      this.spine.state.setAnimation(0, resolved, loop);
      this.animation = resolved;
      this.loop = loop;
      this.animationToken = token;
    }
    this.spine.update(0);
    this.fit();
  }

  fit() {
    if (!this.app || !this.spine) return;
    const { width, height } = this.container.getBoundingClientRect();
    if (!width || !height) return;
    this.app.renderer.resize(width, height);
    const bounds = this.scene.getLocalBounds();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    const scale = Math.min(width / bounds.width, height / bounds.height) * 0.94;
    this.scene.scale.set(scale);
    this.scene.position.set(width / 2 - (bounds.x + bounds.width / 2) * scale, height / 2 - (bounds.y + bounds.height / 2) * scale);
  }

  disposeApp() {
    this.app?.destroy(true, { children: true, texture: false, baseTexture: false });
    this.app = null;
    this.spine = null;
    this.scene = null;
    this.animation = null;
    this.animationToken = null;
    this.leases?.forEach(releaseAsset);
    this.leases = null;
  }

  destroy() {
    this.generation += 1;
    this.observer.disconnect();
    this.disposeApp();
    this.container.replaceChildren();
  }
}
