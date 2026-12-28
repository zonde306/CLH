import { makeMediaResolver, loadSpineAsset, SpineCanvas, assetUrl } from './spine.ts';

function connected(el: HTMLElement | null) { return !!el && el.isConnected; }

export class SakuraPlayer {
  container: HTMLElement;
  generation = 0;
  model: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  toolbar: HTMLElement;
  body: HTMLElement;
  stage: SpineCanvas | null = null;
  img: HTMLImageElement | null = null;
  animSelect: HTMLSelectElement | null = null;
  skinSelect: HTMLSelectElement | null = null;
  syncedSelect: HTMLSelectElement | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.container.style.display = 'flex';
    this.container.style.flexDirection = 'column';
    this.body = document.createElement('div');
    this.body.className = 'sakura-player-body';
    this.body.style.cssText = 'position:relative;flex:1;min-height:0;width:100%;overflow:hidden;';
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'sakura-player-toolbar';
    container.append(this.body, this.toolbar);
  }

  async load(model: any, options: any = {}) {
    const gen = ++this.generation;
    this.model = model;
    if (options.assetRoot) {
      this.assetRoot = options.assetRoot;
      this.resolveMedia = makeMediaResolver(options.assetRoot);
    }
    this.disposeView();

    const ref = this.modelRef(model);
    if (ref) {
      await this.loadSpine(model, ref, options, gen);
      return;
    }
    if (model?.file) {
      await this.loadImage(model, gen);
      return;
    }
    throw new Error('无法识别的模型对象');
  }

  private modelRef(model: any): string | null {
    if (!model) return null;
    if (model.modelRef) return String(model.modelRef);
    if (model.file) {
      const file = String(model.file).replace(/^media\//, '');
      if (file.endsWith('/skeleton.json')) return file.slice(0, -'/skeleton.json'.length);
    }
    if (model.u && (model.kind === 'spine' || model.kind === 'portrait')) return String(model.u);
    return null;
  }

  private async loadImage(model: any, gen: number) {
    const img = document.createElement('img');
    img.className = 'sakura-portrait-img';
    img.alt = model?.label || '角色立绘';
    img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
    this.body.append(img);
    this.img = img;
    if (gen === this.generation && !this.isDestroyed()) img.src = assetUrl(this.assetRoot, String(model.file));
    this.toolbar.dataset.ready = '1';
  }

  private isDestroyed() { return !connected(this.body); }

  private shellSelectIds(): string[] {
    const inDialog = this.container.id === 'motion-stage' || !!this.container.closest('#motion-dialog');
    if (inDialog) return ['animation-select'];
    const inInline = this.container.id === 'inline-motion-stage' || !!this.container.closest('#inline-motion-preview');
    if (inInline) return ['inline-animation-select'];
    return [];
  }

  private syncShellSelect(animations: string[], active: string) {
    for (const id of this.shellSelectIds()) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (!sel) continue;
      sel.replaceChildren();
      for (const name of animations) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        sel.append(option);
      }
      sel.value = animations.includes(active) ? active : (animations[0] || '');
      this.syncedSelect = sel;
    }
  }

  private async loadSpine(model: any, ref: string, options: any, gen: number) {
    const res = await this.resolveMedia('model', ref);
    if (gen !== this.generation || this.isDestroyed()) return;
    const jsonRel = String(res.file || '');
    const atlasRel = String(res.atlas || '');
    if (!jsonRel || !atlasRel) throw new Error('Spine 资源路径缺失');
    const entry = await loadSpineAsset(assetUrl(this.assetRoot, jsonRel), assetUrl(this.assetRoot, atlasRel));
    if (gen !== this.generation || this.isDestroyed()) return;

    const anims = entry.animations.slice();
    if (Array.isArray(model.animations) && model.animations.length !== anims.length) {
      model.animations.splice(0, model.animations.length, ...anims);
    } else {
      model.animations = anims;
    }
    const resDefault = String(res.defaultAnimation || '');
    const optAnim = String(options.animation || '');
    const modelDefault = String(model.defaultAnimation || '');
    const initial = (optAnim && anims.includes(optAnim) && optAnim)
      || (modelDefault && anims.includes(modelDefault) && modelDefault)
      || (resDefault && anims.includes(resDefault) && resDefault)
      || anims[0] || '';
    model.defaultAnimation = initial;

    const stageHost = document.createElement('div');
    stageHost.style.cssText = 'position:absolute;inset:0;';
    this.body.append(stageHost);
    this.stage = new SpineCanvas(stageHost);
    this.stage.setCover(model?.kind !== 'portrait');
    this.stage.setSkeleton(entry, initial, true, '');
    this.toolbar.dataset.ready = '1';

    const skins = entry.skins.filter(name => name !== 'default');
    if (entry.skins.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'sakura-skin-select';
      sel.setAttribute('aria-label', '皮肤 / Skin');
      for (const name of ['default', ...skins]) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = `Skin: ${name}`;
        sel.append(option);
      }
      sel.addEventListener('change', () => this.stage?.setSkin(sel.value));
      this.toolbar.append(sel);
      this.skinSelect = sel;
    }
    if (anims.length) {
      const sel = document.createElement('select');
      sel.className = 'sakura-anim-select';
      sel.setAttribute('aria-label', '动作 / Animation');
      for (const name of anims) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        sel.append(option);
      }
      sel.value = initial;
      sel.addEventListener('change', () => this.setAnimation(sel.value));
      const label = document.createElement('span');
      label.className = 'sakura-anim-count';
      label.textContent = `${anims.length} 动作`;
      this.toolbar.append(label, sel);
      this.animSelect = sel;
    }
    this.syncShellSelect(anims, initial);
    const note = document.getElementById('inline-motion-note');
    if (note && this.shellSelectIds().includes('inline-animation-select')) note.textContent = `${anims.length} 个动作`;
    const mNote = document.getElementById('motion-note');
    if (mNote && this.shellSelectIds().includes('animation-select')) mNote.textContent = `${anims.length} 个动作 · 骨骼动画实时渲染`;
  }

  setAnimation(name: string) {
    if (!this.stage || !name) return;
    const ok = this.stage.setAnimation(name, true);
    if (ok && this.animSelect && this.animSelect.value !== name) this.animSelect.value = name;
    if (ok && this.syncedSelect && this.syncedSelect.value !== name) this.syncedSelect.value = name;
  }

  disposeView() {
    this.syncedSelect = null;
    this.animSelect = null;
    this.skinSelect = null;
    if (this.stage) {
      this.stage.destroy();
      this.stage = null;
    }
    this.body.replaceChildren();
    this.toolbar.replaceChildren();
    this.img = null;
  }

  destroy() {
    this.generation++;
    this.disposeView();
    this.container.replaceChildren();
  }
}
