import type { OresekaSpinePlayer } from './profile.ts';

export class OresekaCatalogView {
  api: any;
  activeCharacter: any = null;
  token = 0;
  cleanups: Array<() => void> = [];

  constructor(api: any) {
    this.api = api;
  }

  renderCatalog(host: HTMLElement, items: any[], opts: { favorites?: Set<string>; tab?: string } = {}): void {
    host.replaceChildren();
    for (const character of items || []) {
      const card = this.api.characterCard(character) as HTMLElement;
      const thumb = card.querySelector('.character-thumbnail');
      const small = card.querySelector('.character-caption small');
      if (small && character.id !== 'main') {
        const parts: string[] = [];
        if (character.storyCount) parts.push(`H剧情 ${character.storyCount} 篇`);
        const r18Count = (character.motions || []).filter((m: { mk?: string }) => m.mk === 'r18').length;
        if (r18Count) parts.push(`${r18Count} 组 R18 Spine`);
        if (parts.length) small.textContent = parts.join(' · ');
      } else if (small && character.id === 'main') {
        small.textContent = '44 篇主线日文全语音剧情';
      }
      if (thumb && character.id !== 'main') {
        const img = document.createElement('img');
        img.alt = character.name || character.id;
        img.loading = 'lazy';
        if (character.icon) img.src = this.api.asset(character.icon);
        thumb.replaceChildren(img);
      } else if (thumb && character.id === 'main') {
        const span = document.createElement('span');
        span.className = 'thumbnail-placeholder';
        span.textContent = '剧';
        thumb.replaceChildren(span);
      }
      if (opts.tab === 'favorites' || opts.favorites?.has(character.id)) card.classList.add('is-favorite');
      host.appendChild(card);
    }
  }

  setBusy(_busy: boolean): void {}

  renderRole(character: any, _library: any): void {
    this.activeCharacter = character;
    const myToken = ++this.token;
    setTimeout(() => {
      if (this.activeCharacter !== character || myToken !== this.token) return;
      this.enhanceRole(character);
    }, 120);
    setTimeout(() => {
      if (this.activeCharacter !== character || myToken !== this.token) return;
      this.enhanceRole(character);
    }, 2200);
  }

  private ensureBarAfter(anchor: HTMLElement | null, id: string): HTMLElement | null {
    if (!anchor || !anchor.parentElement) return null;
    let bar = document.getElementById(id);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = id;
      bar.className = 'or-role-tools-bar';
      anchor.insertAdjacentElement('afterend', bar);
    }
    return bar;
  }

  private enhanceRole(character: any): void {
    // Portrait animation buttons (synced to real skeleton animations when available).
    const motionStage = document.getElementById('role-portrait-motion');
    const forms = document.getElementById('portrait-forms');
    const anchor = forms || motionStage;
    const animBar = this.ensureBarAfter(anchor, 'or-portrait-anims');
    if (animBar) {
      animBar.replaceChildren();
      const label = document.createElement('span');
      label.className = 'or-tools-label';
      label.textContent = '立绘动作：';
      animBar.appendChild(label);
      const player = (motionStage as (HTMLElement & { __oresekaPlayer?: OresekaSpinePlayer }) | null)?.__oresekaPlayer;
      const anims = player?.animations?.length ? player.animations : ['idle'];
      for (const a of anims) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary-button or-anim-btn';
        btn.textContent = a;
        btn.addEventListener('click', () => {
          const p = (document.getElementById('role-portrait-motion') as (HTMLElement & { __oresekaPlayer?: OresekaSpinePlayer }) | null)?.__oresekaPlayer;
          if (p) {
            p.setAnimation(a);
            animBar.querySelectorAll('.or-anim-btn').forEach(b => b.classList.toggle('is-active', b === btn));
          }
        });
        btn.classList.toggle('is-active', a === (player?.currentAnim || 'idle'));
        animBar.appendChild(btn);
      }
    }

    // Quick jump bar to R18 dynamic motions and H stories.
    const motions = Array.isArray(character.motions) ? character.motions : [];
    const r18Indices: Array<{ idx: number; label: string }> = [];
    motions.forEach((m: { mk?: string; label?: string }, idx: number) => {
      if (m.mk === 'r18') r18Indices.push({ idx, label: m.label || `R18 ${idx + 1}` });
    });
    const motionBox = document.getElementById('role-motions');
    const jumpBar = this.ensureBarAfter(motionBox, 'or-r18-jump-bar');
    if (jumpBar) {
      jumpBar.replaceChildren();
      if (r18Indices.length) {
        const l = document.createElement('span');
        l.className = 'or-tools-label';
        l.textContent = '快速预览动态 CG：';
        jumpBar.appendChild(l);
        for (const item of r18Indices) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'secondary-button or-r18-jump-btn';
          b.textContent = `${item.label} ▶`;
          b.dataset.motionIndex = String(item.idx);
          b.addEventListener('click', () => {
            const tab = document.getElementById(`motion-tab-${item.idx}`);
            tab?.click();
            document.getElementById('inline-motion-preview')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          jumpBar.appendChild(b);
        }
      }
    }
  }

  destroy(): void {
    this.token++;
    this.activeCharacter = null;
    for (const fn of this.cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
    document.getElementById('or-portrait-anims')?.remove();
    document.getElementById('or-r18-jump-bar')?.remove();
  }
}
