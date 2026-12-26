import { makeMediaResolver } from './story-player.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

interface VoiceItem { tag: string; label: string; group?: string; voiceKey: string; file?: string }
interface CgItem { id?: string; label?: string; file?: string; bannerKey?: string; bgKey?: string }

export class SapphirerCatalogView {
  api: any;
  asset: (file: string) => string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  portraitToken = 0;
  destroyed = false;
  cleanups: Array<() => void> = [];
  events = new AbortController();
  voiceMap = new WeakMap<HTMLElement, VoiceItem>();
  cgMap = new WeakMap<HTMLElement, CgItem>();
  voiceAudio = new Audio();
  boundRoles = new WeakSet<HTMLElement>();

  constructor(api: any) {
    this.api = api;
    this.asset = api.asset || ((file: string) => `library/${file}`);
    this.resolveMedia = makeMediaResolver(this.asset(''));

    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const elTarget = entry.target as HTMLImageElement;
        const key = elTarget.dataset.iconKey;
        if (!key) continue;
        this.resolveMedia('icon', key).then(res => {
          if (!this.destroyed && elTarget.isConnected) elTarget.src = this.asset(res.file);
        }).catch(() => {});
      }
    }, { rootMargin: '300px' });

    this.cgObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.cgObserver?.unobserve(entry.target);
        const btn = entry.target as HTMLButtonElement;
        const item = this.cgMap.get(btn);
        if (!item) continue;
        this.loadCgItem(item).then(res => {
          if (this.destroyed || !btn.isConnected) return;
          item.file = res.file;
          const img = btn.querySelector('img') as HTMLImageElement | null;
          if (img) img.src = this.asset(res.file);
        }).catch(() => {});
      }
    }, { rootMargin: '300px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.iconObserver?.disconnect();
    host.classList.add('sapp-catalog-grid');
    host.replaceChildren();
    for (const character of items) {
      const card = el('div', 'character-card sapp-card');
      const open = el('button', 'character-open sapp-card-open');
      open.type = 'button';
      open.dataset.characterId = character.id;
      open.setAttribute('aria-label', `鉴赏 ${character.name}`);

      const thumb = el('span', 'character-thumbnail sapp-card-thumb');
      const img = el('img', 'sapp-card-img');
      img.alt = character.name;
      img.loading = 'lazy';
      const iconKey = character.iconKey || 'lb_r_013.png';
      if (character.icon) img.src = this.asset(character.icon);
      else img.dataset.iconKey = iconKey;
      thumb.append(img);
      if (this.iconObserver) this.iconObserver.observe(img);

      const caption = el('span', 'character-caption sapp-card-caption');
      const sub = character.id === 'main'
        ? '全剧本总览 · 1,552 篇'
        : [character.rarityLabel || '', character.cv ? `CV: ${character.cv}` : `No.${character.id}`].filter(Boolean).join(' · ');
      caption.append(el('strong', '', character.name), el('small', character.collected ? 'available' : '', sub));

      open.append(thumb, caption);
      open.addEventListener('click', () => { if (!this.destroyed) this.api.openRole?.(character); }, { signal: this.events.signal });
      card.append(open);
      if ((favorites instanceof Set && favorites.has(character.id)) || tab === 'favorites') card.classList.add('is-favorite');
      host.append(card);
    }
  }

  setBusy(_busy: boolean) {}

  renderRole(character: any, library: any) {
    if (this.destroyed) return;
    this.activeCharacter = character;
    this.voiceAudio.pause();
    this.portraitToken++;
    const token = this.portraitToken;
    queueMicrotask(() => {
      if (!this.destroyed && token === this.portraitToken && this.activeCharacter === character) {
        this.enhanceRole(character, library);
      }
    });
  }

  private listen(elTarget: HTMLElement, type: string, handler: (e: any) => void, capture = false) {
    elTarget.addEventListener(type, handler, capture);
    this.cleanups.push(() => elTarget.removeEventListener(type, handler, capture));
  }

  private enhanceRole(character: any, _library: any) {
    if (this.destroyed || this.activeCharacter !== character) return;
    const token = this.portraitToken;

    const desc = $('role-description');
    if (desc) {
      const cvText = character.cv ? `CV：${character.cv}` : '';
      const rarity = character.rarityLabel || '';
      const bio = character.bio ? ` · ${String(character.bio).slice(0, 90)}` : '';
      desc.textContent = character.id === 'main'
        ? '全角色与主线/支线/好感剧情总览（点击「剧情」页签播放全部内置剧本）'
        : [cvText, rarity].filter(Boolean).join(' · ') + bio;
    }

    // Role avatar icon
    const icon = $('role-icon') as HTMLImageElement | null;
    if (icon && character.iconKey) {
      this.resolveMedia('icon', String(character.iconKey)).then(res => {
        if (this.destroyed || this.activeCharacter !== character) return;
        icon.src = this.asset(res.file);
      }).catch(() => {});
    }

    const syncPortrait = () => {
      if (this.destroyed || this.activeCharacter !== character || token !== this.portraitToken) return;
      const forms = $('portrait-forms');
      const phase = forms?.dataset.phase || '';
      const portraits = character.portraits || [];
      const slot = portraits.find((p: any) => p.phase === phase) || portraits[0];
      const art = $('role-art') as HTMLImageElement | null;
      if (!slot) return;
      if (slot.model) {
        if (art) art.hidden = true;
        if (icon) icon.hidden = true;
        return;
      }
      if (!art) return;
      const portraitKey = slot.portraitKey || slot.portraitFile || '';
      if (!portraitKey) {
        art.hidden = !slot.file;
        if (slot.file) art.src = this.asset(slot.file);
        return;
      }
      this.resolveMedia('portrait', String(portraitKey)).then(res => {
        if (this.destroyed || this.activeCharacter !== character || token !== this.portraitToken) return;
        slot.file = res.file;
        art.src = this.asset(res.file);
        art.alt = `${character.name} · ${slot.label || '立绘'}`;
        art.hidden = false;
        if (icon) icon.hidden = true;
      }).catch(() => {});
    };

    syncPortrait();
    const forms = $('portrait-forms');
    if (forms && !forms.dataset.sappBound) {
      forms.dataset.sappBound = '1';
      forms.addEventListener('click', () => queueMicrotask(syncPortrait), { signal: this.events.signal });
    }

    this.enhanceGallery(character);
    this.enhanceVoices(character);
  }

  private loadCgItem(item: CgItem): Promise<{ file: string }> {
    if (item.bannerKey) return this.resolveMedia('banner', item.bannerKey);
    if (item.bgKey) return this.resolveMedia('bg', item.bgKey);
    return Promise.reject(new Error('CG 缺少资源键'));
  }

  private enhanceGallery(character: any) {
    const media = $('role-media');
    if (!media) return;
    this.cgObserver?.disconnect();
    const cg: CgItem[] = character.cg || [];
    Array.from(media.children).forEach((child, index) => {
      const btn = child as HTMLButtonElement;
      const item = cg[index];
      if (!item || !btn.classList.contains('role-image')) return;
      this.cgMap.set(btn, item);
      btn.dataset.sappCgIndex = String(index);
      const caption = btn.querySelector('.gallery-caption');
      if (caption) caption.textContent = item.label || `素材 ${index + 1}`;
      const img = btn.querySelector('img') as HTMLImageElement | null;
      if (!img) return;
      if (item.file) img.src = this.asset(item.file);
      else {
        img.removeAttribute('src');
        this.loadCgItem(item).then(res => {
          if (this.destroyed || !btn.isConnected) return;
          item.file = res.file;
          img.src = this.asset(res.file);
        }).catch(() => {});
      }
    });

    if (!this.boundRoles.has(media)) {
      this.boundRoles.add(media);
      this.listen(media, 'click', e => {
        if (this.destroyed) return;
        const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
        if (!btn) return;
        const item = this.cgMap.get(btn);
        if (!item) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.loadCgItem(item).then(res => {
          item.file = res.file;
          const img = btn.querySelector('img') as HTMLImageElement | null;
          if (img) img.src = this.asset(res.file);
          this.openImagePreview(character.name, res.file, item.label || '');
        }).catch(() => {});
      }, true);
    }
  }

  private openImagePreview(name: string, file: string, label: string) {
    const title = $('image-title');
    const img = $('cg-image') as HTMLImageElement | null;
    const dialog = $('image-dialog') as HTMLDialogElement | null;
    if (title) title.textContent = `${name} · ${label || 'CG'}`;
    if (img) img.src = this.asset(file);
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.open = true;
    }
  }

  private enhanceVoices(character: any) {
    const container = $('role-voices');
    if (!container) return;
    const voices: VoiceItem[] = character.voices || [];
    const groupsOrder: string[] = [];
    for (const v of voices) {
      const g = v.group || '角色语音';
      if (!groupsOrder.includes(g)) groupsOrder.push(g);
    }
    const groupSections = Array.from(container.querySelectorAll<HTMLElement>('.voice-category'));
    groupSections.forEach((sec, gIdx) => {
      const gName = groupsOrder[gIdx];
      if (!gName) return;
      const items = voices.filter(v => (v.group || '角色语音') === gName);
      const buttons = Array.from(sec.querySelectorAll<HTMLElement>('.voice-choice'));
      buttons.forEach((btn, i) => {
        const item = items[i];
        if (!item) return;
        this.voiceMap.set(btn, item);
        btn.dataset.voiceTag = item.tag;
      });
    });

    if (!this.boundRoles.has(container)) {
      this.boundRoles.add(container);
      this.listen(container, 'click', e => {
        if (this.destroyed) return;
        const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLElement | null;
        if (!btn) return;
        const item = this.voiceMap.get(btn);
        if (!item) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.voiceAudio.pause();
        this.resolveMedia('voice', item.voiceKey).then(res => {
          if (this.destroyed) return;
          item.file = res.file;
          this.voiceAudio.src = this.asset(res.file);
          this.voiceAudio.play().catch(() => {});
          const title = $('role-voice-title');
          if (title) { title.textContent = item.label; title.hidden = false; }
          for (const b of container.querySelectorAll<HTMLElement>('.voice-choice')) b.setAttribute('aria-pressed', String(b === btn));
        }).catch(() => {});
      }, true);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    this.voiceAudio.pause();
    this.voiceAudio.src = '';
  }
}
