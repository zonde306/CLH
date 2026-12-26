import { makeMediaResolver, loadSpineAsset, SpineCanvas, assetUrl } from './media.ts';

function connected(el: HTMLElement | null) { return !!el && el.isConnected; }

export class Player {
  container: HTMLElement;
  generation = 0;
  model: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  toolbar: HTMLElement;
  body: HTMLElement;
  stage: SpineCanvas | null = null;
  img: HTMLImageElement | null = null;
  selectSync: HTMLSelectElement | null = null;
  skinSelect: HTMLSelectElement | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.container.style.display = 'flex';
    this.container.style.flexDirection = 'column';
    this.body = document.createElement('div');
    this.body.className = 'asr-player-body';
    this.body.style.cssText = 'position:relative;flex:1;min-height:0;width:100%;overflow:hidden;';
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'asr-spine-toolbar';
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

    if (model && model.bundle && model.asset) {
      await this.loadSpine(model, options, gen);
      return;
    }
    await this.loadImage(model, gen);
  }

  private async loadImage(model: any, gen: number) {
    const img = document.createElement('img');
    img.className = 'asr-portrait-img';
    img.alt = model?.label || '角色立绘';
    img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
    this.body.append(img);
    this.img = img;
    const applyUrl = (u: string) => { if (gen === this.generation && !this.isDestroyed()) img.src = assetUrl(this.assetRoot, u); };
    if (model?.file) {
      img.src = assetUrl(this.assetRoot, String(model.file));
      img.addEventListener('error', () => {
        if (model?.u && gen === this.generation) {
          this.resolveMedia('tachie', String(model.u)).then(res => applyUrl(String(res.file))).catch(() => {});
        }
      }, { once: true });
    } else if (model?.u) {
      const res = await this.resolveMedia('tachie', String(model.u));
      applyUrl(String(res.file));
    }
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
        const o = document.createElement('option');
        o.value = name; o.textContent = name;
        sel.append(o);
      }
      sel.value = animations.includes(active) ? active : (animations[0] || '');
      this.selectSync = sel;
    }
  }

  private async loadSpine(model: any, options: any, gen: number) {
    const key = `${model.bundle}/${model.asset}`;
    const defaultIdle = String(model.defaultIdle || '');
    const res = await this.resolveMedia('spine', key, defaultIdle);
    if (gen !== this.generation || this.isDestroyed()) return;

    const jsonRel = String(res.file || '');
    const atlasRel = String(res.atlas || '');
    if (!jsonRel || !atlasRel) throw new Error('Spine 资源路径缺失');
    const entry = await loadSpineAsset(assetUrl(this.assetRoot, jsonRel), assetUrl(this.assetRoot, atlasRel));
    if (gen !== this.generation || this.isDestroyed()) return;

    const anims = entry.animations.slice();
    if (Array.isArray(model.animations)) model.animations.splice(0, model.animations.length, ...anims);
    else model.animations = anims;
    const resDefault = String(res.defaultAnimation || '');
    const optAnim = String(options.animation || '');
    const initial = (optAnim && anims.includes(optAnim) && optAnim)
      || (resDefault && anims.includes(resDefault) && resDefault)
      || (model.defaultAnimation && anims.includes(model.defaultAnimation) && model.defaultAnimation)
      || anims[0] || '';

    const stageHost = document.createElement('div');
    stageHost.style.cssText = 'position:absolute;inset:0;';
    this.body.append(stageHost);
    this.stage = new SpineCanvas(stageHost);
    this.stage.setCover(model?.kind !== 'portrait');
    this.stage.setSkeleton(entry, initial, true, '');
    this.model.defaultAnimation = initial;

    // Toolbar: skins dropdown (when multiple) + animation dropdown.
    const skins = entry.skins.filter(s => s !== 'default');
    if (skins.length >= 1 && entry.skins.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'asr-skin-select';
      sel.setAttribute('aria-label', '皮肤 / Skin');
      const all = ['default', ...skins.filter(s => s !== 'default')];
      for (const s of all) {
        const o = document.createElement('option'); o.value = s; o.textContent = `Skin: ${s}`; sel.append(o);
      }
      sel.addEventListener('change', () => this.stage?.setSkin(sel.value));
      this.toolbar.append(sel);
      this.skinSelect = sel;
    }
    if (anims.length) {
      const label = document.createElement('span');
      label.className = 'asr-anim-count';
      label.textContent = `${anims.length} 动作`;
      this.toolbar.append(label);
    }
    this.syncShellSelect(anims, initial);
    const note = document.getElementById('inline-motion-note');
    if (note && this.shellSelectIds().includes('inline-animation-select')) note.textContent = `${anims.length} 个动作`;
    const mNote = document.getElementById('motion-note');
    if (mNote && this.shellSelectIds().includes('animation-select')) mNote.textContent = `${anims.length} 个动作 · 骨骼动画实时渲染`;
    this.toolbar.dataset.ready = '1';
  }

  setAnimation(name: string) {
    if (!this.stage || !name) return;
    const ok = this.stage.setAnimation(name, true);
    if (ok && this.selectSync && this.selectSync.value !== name) this.selectSync.value = name;
    if (ok && this.skinSelect && this.stage.currentSkin) this.skinSelect.value = this.stage.currentSkin;
  }

  disposeView() {
    this.selectSync = null;
    this.skinSelect = null;
    if (this.stage) { this.stage.destroy(); this.stage = null; }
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
