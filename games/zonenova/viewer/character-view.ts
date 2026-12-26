import { makeMediaResolver, assetUrl } from './spine41.ts';
import { InteractiveCGPlayer, type IcgConfig } from './interactive-cg.ts';

const PORTRAIT_ANIMS = ['1_idle', '1_hurt', '2_idle', '2_hurt', '3_idle', '3_hurt', '3_idle_ex', '3_hurt_ex'];

interface IcgCacheItem extends IcgConfig {
  infoId: number;
  m_InfoId?: number;
  CGIndex?: number;
  spineCharId: number;
  spineCgIndex: number;
}

export class ZonenovaCatalogView {
  api: any;
  assetRoot: string;
  resolveMedia: (kind: string, u: string) => Promise<any>;
  iconObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  token = 0;
  boundElements = new Set<Element>();
  cleanups: Array<() => void> = [];
  icgListPromise: Promise<IcgCacheItem[]> | null = null;
  icgPlayer: InteractiveCGPlayer | null = null;
  voiceAudio: HTMLAudioElement;

  constructor(api: any) {
    this.api = api;
    this.assetRoot = api?.asset ? api.asset('') : '/games/zonenova/library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
  }

  loadIcgList(): Promise<IcgCacheItem[]> {
    if (!this.icgListPromise) {
      this.icgListPromise = fetch(assetUrl(this.assetRoot, 'metadata/zn-icg.json'), { cache: 'force-cache' })
        .then(async r => { if (!r.ok) throw new Error('ICG meta 读取失败'); return await r.json(); })
        .catch(() => []);
    }
    return this.icgListPromise;
  }

  renderCatalog(host: HTMLElement, items: any[], opts: { favorites?: Set<string>; tab?: string } = {}): void {
    this.iconObserver?.disconnect();
    host.replaceChildren();
    for (const character of items || []) {
      const card = this.api.characterCard(character) as HTMLElement;
      const thumb = card.querySelector('.character-thumbnail');
      const small = card.querySelector('.character-caption small');
      if (small && character.id !== 'main') {
        const parts: string[] = [];
        if (character.nameZh && character.nameZh !== character.name) parts.push(character.nameZh);
        if (character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
        if (character.interactiveCgCount) parts.push(`${character.interactiveCgCount} 组互动`);
        if (character.cgSpineCount) parts.push(`${character.cgSpineCount} 动态CG`);
        if (character.collected) parts.push('已缓存');
        if (parts.length) small.textContent = parts.join(' · ');
      }
      if (thumb && character.id !== 'main') {
        const img = document.createElement('img');
        img.alt = character.name || character.id;
        img.loading = 'lazy';
        img.dataset.znIconKey = `CharIcon_${character.id}`;
        if (character.icon) { img.src = this.api.asset(character.icon); img.dataset.loaded = '1'; }
        thumb.replaceChildren(img);
        if (!character.icon) this.iconObserver?.observe(img);
      } else if (thumb && character.id === 'main') {
        const span = document.createElement('span');
        span.className = 'thumbnail-placeholder';
        span.textContent = '剧';
        thumb.replaceChildren(span);
      }
      if (opts.tab === 'favorites' || opts.favorites?.has(character.id)) card.classList.add('is-favorite');
      host.appendChild(card);
    }
    if (!this.iconObserver) {
      this.iconObserver = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const img = e.target as HTMLImageElement;
          this.iconObserver?.unobserve(img);
          const key = img.dataset.znIconKey;
          if (!key) continue;
          this.resolveMedia('icon', key).then(r => {
            if (img.isConnected && (r as { file?: string }).file) { img.src = this.api.asset((r as { file: string }).file); img.dataset.loaded = '1'; }
          }).catch(() => {});
        }
      }, { rootMargin: '300px' });
      host.querySelectorAll<HTMLImageElement>('img[data-zn-icon-key]:not([data-loaded="1"])').forEach(img => this.iconObserver?.observe(img));
    }
  }

  setBusy(_busy: boolean): void {}

  listen<K extends keyof HTMLElementEventMap>(el: HTMLElement, type: K, fn: (ev: HTMLElementEventMap[K]) => void, capture = false): void {
    el.addEventListener(type, fn as EventListener, capture);
    this.boundElements.add(el);
    this.cleanups.push(() => el.removeEventListener(type, fn as EventListener, capture));
  }

  renderRole(character: any, _library: any): void {
    this.activeCharacter = character;
    const myToken = ++this.token;
    queueMicrotask(() => {
      if (this.activeCharacter !== character || myToken !== this.token) return;
      this.enhanceRole(character);
      // Shell renders portrait/voices asynchronously on click; re-apply after short tick if still current.
      setTimeout(() => {
        if (this.activeCharacter === character && myToken === this.token) this.enhanceRole(character);
      }, 120);
    });
  }

  private ensureBarAfter(anchor: HTMLElement | null, id: string): HTMLElement | null {
    if (!anchor || !anchor.parentElement) return null;
    let bar = document.getElementById(id);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = id;
      bar.className = 'zn-role-tools-bar';
      anchor.insertAdjacentElement('afterend', bar);
    }
    return bar;
  }

  private async enhanceRole(character: any): Promise<void> {
    // 1. Portrait motion buttons.
    const motionStage = document.getElementById('role-portrait-motion');
    const forms = document.getElementById('portrait-forms');
    const anchor = forms || motionStage;
    const animBar = this.ensureBarAfter(anchor, 'zn-portrait-anims');
    if (animBar) {
      animBar.replaceChildren();
      const label = document.createElement('span');
      label.className = 'zn-tools-label';
      label.textContent = '立绘动作：';
      animBar.appendChild(label);
      for (const a of PORTRAIT_ANIMS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary-button zn-anim-btn';
        btn.textContent = a;
        btn.addEventListener('click', () => {
          const p = (document.getElementById('role-portrait-motion') as (HTMLElement & { __znPlayer?: { setAnimation: (n: string) => void } }) | null)?.__znPlayer;
          if (p) {
            p.setAnimation(a);
            animBar.querySelectorAll('.zn-anim-btn').forEach(b => b.classList.toggle('is-active', b === btn));
          }
        });
        if (a === '1_idle') btn.classList.add('is-active');
        animBar.appendChild(btn);
      }
    }

    // 2. Interactive CG entry buttons.
    const icgBar = this.ensureBarAfter(animBar || anchor, 'zn-icg-entry-bar');
    const icgList = await this.loadIcgList();
    if (!icgBar || this.activeCharacter !== character) return;
    icgBar.replaceChildren();
    const cidNum = Number(character.id);
    const charIcgs = icgList.filter(it => Number(it.charId || it.spineCharId) === cidNum).sort((a, b) => (a.CGIndex || 0) - (b.CGIndex || 0) || a.infoId - b.infoId);
    if (charIcgs.length) {
      const label = document.createElement('span');
      label.className = 'zn-tools-label';
      label.textContent = '点击互动 CG：';
      icgBar.appendChild(label);
      for (const it of charIcgs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary-button zn-icg-open-btn';
        btn.dataset.icgId = String(it.infoId);
        btn.textContent = `互动 CG ${it.CGIndex || 1}`;
        btn.addEventListener('click', () => {
          if (!this.icgPlayer) this.icgPlayer = new InteractiveCGPlayer(this.assetRoot);
          const copy: IcgConfig = {
            ...it,
            spineCharId: it.spineCharId || cidNum,
            spineCgIndex: it.spineCgIndex || it.CGIndex || 1,
          };
          this.icgPlayer.open(copy).catch(() => {});
        });
        icgBar.appendChild(btn);
      }
    }

    // 3. Custom lazy-resolved voice buttons (override shell's file-based buttons).
    const voiceBox = document.getElementById('role-voices');
    if (voiceBox && !voiceBox.dataset.znEnhanced) {
      voiceBox.dataset.znEnhanced = '1';
      this.listen(voiceBox, 'click', e => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest('.voice-choice') as HTMLButtonElement | null;
        if (!btn || !btn.dataset.znVoice) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const tag = btn.dataset.znVoice;
        this.resolveMedia('voice', tag).then(r => {
          const file = (r as { file?: string }).file;
          if (!file) return;
          const url = this.api.asset(file);
          const player = document.getElementById('role-voice-player') as HTMLAudioElement | null;
          const title = document.getElementById('role-voice-title');
          if (title) { title.textContent = btn.textContent || tag; title.hidden = false; }
          voiceBox.querySelectorAll('.voice-choice').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
          if (player) { player.hidden = false; player.src = url; player.load(); player.play().catch(() => {}); }
          else { this.voiceAudio.src = url; this.voiceAudio.play().catch(() => {}); }
        }).catch(err => console.warn('[zonenova] 语音解析失败', tag, err));
      }, true);
    }
    if (voiceBox) {
      const tags: string[] = (character.voiceKeys || []).map((v: unknown) => String(v));
      if (tags.length && voiceBox.children.length !== tags.length) {
        voiceBox.replaceChildren();
        for (const tag of tags) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'voice-choice zn-voice-btn';
          b.dataset.znVoice = tag;
          b.setAttribute('aria-pressed', 'false');
          const short = tag.includes('_voice_') ? tag.slice(tag.indexOf('_voice_') + 7) : tag;
          b.textContent = `${short}  🔊`;
          b.title = tag;
          voiceBox.appendChild(b);
        }
      }
    }
  }

  destroy(): void {
    this.token++;
    this.activeCharacter = null;
    this.iconObserver?.disconnect();
    this.iconObserver = null;
    for (const fn of this.cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
    this.boundElements.clear();
    this.icgPlayer?.destroy();
    this.icgPlayer = null;
    this.voiceAudio.pause();
    document.getElementById('zn-portrait-anims')?.remove();
    document.getElementById('zn-icg-entry-bar')?.remove();
  }
}
