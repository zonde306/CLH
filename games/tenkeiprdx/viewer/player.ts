import * as PIXI from 'pixi.js';
import { Spine } from 'pixi-spine';
import '@pixi/unsafe-eval';

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

/** Shared media resolver endpoint derived from library asset root. */
export function mediaApiUrl(assetRoot: string): string {
  return assetRoot.replace(/library\/?$/, 'api/media-resolve');
}

export function libraryFileUrl(assetRoot: string, file: string): string {
  const clean = String(file || '').replace(/^\/+/, '');
  const encoded = clean.split('/').map(encodeURIComponent).join('/');
  return new URL(assetRoot.replace(/\/?$/, '/') + encoded, location.href).href;
}

const spineResolvePromises = new Map<string, Promise<any>>();
export function resolveSpineBundle(assetRoot: string, rel: string): Promise<any> {
  const key = `${assetRoot}|${rel}`;
  if (spineResolvePromises.has(key)) return spineResolvePromises.get(key)!;
  const api = mediaApiUrl(assetRoot);
  const p = fetch(`${api}?k=spine&u=${encodeURIComponent(rel)}`)
    .then(async res => {
      const body = await res.json();
      if (!res.ok || !body.skel) throw new Error(body.error || `立绘导出失败 HTTP ${res.status}`);
      return body;
    })
    .catch(err => {
      spineResolvePromises.delete(key);
      throw err;
    });
  spineResolvePromises.set(key, p);
  return p;
}

const spineDataCache = new Map<string, Promise<any>>();
export function loadSpineData(assetRoot: string, skelFile: string, atlasFile: string): Promise<any> {
  const key = `${assetRoot}|${skelFile}|${atlasFile}`;
  if (spineDataCache.has(key)) return spineDataCache.get(key)!;
  const src = libraryFileUrl(assetRoot, skelFile);
  const atlasUrl = libraryFileUrl(assetRoot, atlasFile);
  const p = PIXI.Assets.load({
    src,
    data: {
      spineAtlasFile: atlasUrl,
      imageMetadata: { preferCreateImageBitmap: false },
    },
  }).catch(err => {
    spineDataCache.delete(key);
    throw err;
  });
  spineDataCache.set(key, p);
  return p;
}

const imageResolvePromises = new Map<string, Promise<any>>();
export function resolveImageBundle(assetRoot: string, rel: string): Promise<any> {
  const key = `${assetRoot}|${rel}`;
  if (imageResolvePromises.has(key)) return imageResolvePromises.get(key)!;
  const api = mediaApiUrl(assetRoot);
  const p = fetch(`${api}?k=image&u=${encodeURIComponent(rel)}`)
    .then(async res => {
      const body = await res.json();
      if (!res.ok || !body.file) throw new Error(body.error || `图片导出失败 HTTP ${res.status}`);
      return body;
    })
    .catch(err => {
      imageResolvePromises.delete(key);
      throw err;
    });
  imageResolvePromises.set(key, p);
  return p;
}

const audioResolvePromises = new Map<string, Promise<any>>();
export function resolveAudioUrl(assetRoot: string, kind: string, params: Record<string, string>): Promise<string> {
  const qs = new URLSearchParams({ k: kind, ...params }).toString();
  const key = `${assetRoot}|${qs}`;
  if (audioResolvePromises.has(key)) return audioResolvePromises.get(key)!;
  const api = mediaApiUrl(assetRoot);
  const p = fetch(`${api}?${qs}`)
    .then(async res => {
      const body = await res.json();
      if (!res.ok || !body.file) throw new Error(body.error || `音频导出失败 HTTP ${res.status}`);
      return libraryFileUrl(assetRoot, body.file);
    })
    .catch(err => {
      audioResolvePromises.delete(key);
      throw err;
    });
  audioResolvePromises.set(key, p);
  return p;
}

/** Registry of live Player instances so custom role controls can reach the current host instance. */
export const playerRegistry: Array<{ player: Player; containerId: string }> = [];
export function findPlayerByContainer(containerId: string): Player | null {
  for (let i = playerRegistry.length - 1; i >= 0; i--) {
    const item = playerRegistry[i];
    if (item.containerId === containerId && !item.player.destroyed) return item.player;
  }
  return null;
}

const EXPRESSION_LABELS: Record<string, string> = {
  idle_normal: '通常',
  idle_joy: '笑顔',
  idle_sad: '悲しみ',
  idle_angry: '怒り',
  idle_surprise: '驚き',
  idle_unique: '特別',
  idle_shy: '照れ',
};

export function expressionLabel(anim: string): string {
  if (Object.prototype.hasOwnProperty.call(EXPRESSION_LABELS, anim)) return EXPRESSION_LABELS[anim];
  return anim;
}

export class Player {
  container: HTMLElement;
  app: any = null;
  spine: any = null;
  model: any = null;
  generation = 0;
  observer: ResizeObserver | null = null;
  animation: string | null = null;
  loop = true;
  viewScale = 1;
  destroyed = false;

  constructor(container: HTMLElement) {
    this.container = container;
    playerRegistry.push({ player: this, containerId: container.id || '' });
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
  }

  async load(model: any, options: any = {}) {
    const generation = ++this.generation;
    this.dispose();
    this.model = model;
    const assetRoot = options.assetRoot || './library/';
    let rel = model?.rel;
    if (!rel && model?.model) rel = model.rel;
    if (!rel) {
      if (model?.file && /\.(png|jpg|webp)$/i.test(model.file)) {
        return this.loadStaticImage(model.file, assetRoot, options);
      }
      throw new Error('该模型缺少资源地址 (rel)');
    }
    const exported = await resolveSpineBundle(assetRoot, rel);
    if (this.destroyed || generation !== this.generation || !this.container.isConnected) return;
    const data = await loadSpineData(assetRoot, exported.skel, exported.atlas);
    if (this.destroyed || generation !== this.generation || !this.container.isConnected) return;

    this.app = new PIXI.Application({
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    });
    this.app.view.style.display = 'block';
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    this.container.replaceChildren(this.app.view);
    this.spine = new Spine(data.spineData);
    this.app.stage.addChild(this.spine);

    // Keep model.animations synced with real skeleton animations when available.
    const realAnims: string[] = this.spine.skeleton?.data?.animations?.map((a: any) => a.name) || [];
    if (realAnims.length && Array.isArray(model.animations)) {
      model.animations = model.animations.filter((a: string) => realAnims.includes(a));
      if (!model.animations.length) model.animations = realAnims.slice(0, 8);
    } else if (realAnims.length) {
      model.animations = realAnims.slice();
    }

    this.setAnimation(options.animation || model.defaultAnimation || model.animations?.[0], options.loop !== false);
    if (options.skin) this.setSkin(options.skin);
    this.syncMotionSelect();
    this.fit();
    this.app.render();
    this.container.dispatchEvent(new CustomEvent('tkp-player-ready', { bubbles: true, detail: { player: this } }));
  }

  async loadStaticImage(file: string, assetRoot: string, options: any) {
    void options;
    const img = document.createElement('img');
    img.src = libraryFileUrl(assetRoot, file);
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'contain';
    this.container.replaceChildren(img);
  }

  setAnimation(name: string, loop = true) {
    if (!this.spine) return;
    const dataAnims: string[] = this.spine.skeleton?.data?.animations?.map((a: any) => a.name) || [];
    const modelAnims: string[] = this.model?.animations || [];
    const pool = dataAnims.length ? dataAnims : modelAnims;
    if (!pool.length) return;
    let resolved = name;
    if (!pool.includes(resolved)) {
      resolved = pool.includes('idle_normal') ? 'idle_normal' : pool.includes('Wait') ? 'Wait' : pool[0];
    }
    if (this.animation !== resolved || this.loop !== loop) {
      this.spine.state.setAnimation(0, resolved, loop);
      this.spine.update(0);
      this.animation = resolved;
      this.loop = loop;
    }
    this.fit();
    this.app?.render();
    this.container.dispatchEvent(new CustomEvent('tkp-animation-change', { bubbles: true }));
  }

  getSkins(): string[] {
    const skins = this.spine?.skeleton?.data?.skins || [];
    return skins.map((s: any) => s.name).filter(Boolean);
  }

  setSkin(name: string) {
    if (!this.spine || !name) return false;
    const skin = this.spine.skeleton.data.findSkin(name);
    if (!skin) return false;
    this.spine.skeleton.setSkin(skin);
    this.spine.skeleton.setSlotsToSetupPose();
    const anim = this.animation;
    if (anim) this.spine.state.setAnimation(0, anim, this.loop);
    this.spine.update(0);
    this.fit();
    this.app?.render();
    return true;
  }

  setViewTransform(scale = 1, x = 0, y = 0) {
    void x;
    void y;
    this.viewScale = scale > 0 ? scale : 1;
    this.fit();
  }

  private syncMotionSelect() {
    const id = this.container.id;
    if (id !== 'inline-motion-stage' && id !== 'motion-preview' && !this.container.closest('#inline-motion-preview, #motion-dialog')) return;
    const select = (document.getElementById('inline-animation-select') || document.getElementById('animation-select')) as HTMLSelectElement | null;
    if (!select || !this.spine) return;
    const anims: string[] = this.spine.skeleton.data.animations.map((a: any) => a.name);
    if (select.options.length !== anims.length) {
      select.replaceChildren();
      for (const a of anims) {
        const opt = document.createElement('option');
        opt.value = a;
        opt.textContent = a;
        select.append(opt);
      }
    }
    if (this.animation && anims.includes(this.animation)) select.value = this.animation;
  }

  fit() {
    if (!this.app || !this.spine) return;
    const { width, height } = this.container.getBoundingClientRect();
    if (!width || !height) return;
    this.app.renderer.resize(width, height);
    this.spine.update(0);
    const bounds = this.spine.getLocalBounds();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    const isCg = this.model?.kind === 'cg';
    const base = isCg
      ? Math.min(width / bounds.width, height / bounds.height) * 0.98
      : Math.min(width / bounds.width, height / bounds.height) * 0.92;
    const scale = base * this.viewScale;
    const bottomBias = isCg ? height / 2 : height * 0.5;
    this.spine.scale.set(scale);
    this.spine.position.set(
      width / 2 - (bounds.x + bounds.width / 2) * scale,
      bottomBias - (bounds.y + bounds.height / 2) * scale,
    );
    this.app.render();
  }

  dispose() {
    try {
      this.app?.destroy(true, { children: true, texture: false, baseTexture: false });
    } catch {
      /* ignore */
    }
    this.app = null;
    this.spine = null;
    this.animation = null;
    if (this.container) this.container.replaceChildren();
  }

  destroy() {
    this.destroyed = true;
    this.generation++;
    this.observer?.disconnect();
    this.observer = null;
    this.dispose();
    const idx = playerRegistry.findIndex(e => e.player === this);
    if (idx >= 0) playerRegistry.splice(idx, 1);
  }
}
