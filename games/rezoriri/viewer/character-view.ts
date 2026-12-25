import { makeMediaResolver, assetUrl } from './spine-common.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class RezoririCatalogView {
  api: any;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  destroyed = false;
  cleanups: Array<() => void> = [];
  boundElements = new Set<HTMLElement>();

  constructor(api: any) {
    this.api = api;
    this.resolveMedia = makeMediaResolver(api.asset(''));
    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const el = entry.target as HTMLImageElement;
        const uni = el.dataset.uni;
        if (!uni) continue;
        this.resolveMedia('icon', uni).then(res => {
          if (!this.destroyed && el.dataset.uni === uni && res?.file) el.src = assetUrl(this.api.asset(''), res.file);
        }).catch(() => {});
      }
    }, { rootMargin: '250px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.iconObserver?.disconnect();
    host.replaceChildren();
    for (const character of items) {
      const card = this.api.characterCard(character);
      const thumb = card.querySelector('.character-thumbnail');
      const caption = card.querySelector('.character-caption small');
      if (caption && character.id !== 'main') {
        const parts: string[] = [];
        if (character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
        if (character.motions?.length) parts.push(`${character.motions.length} 动态CG`);
        if (character.rarityLabel) parts.unshift(character.rarityLabel);
        caption.textContent = parts.join(' · ') || caption.textContent;
      }
      if (thumb) {
        if (character.id !== 'main') {
          const img = document.createElement('img');
          img.alt = character.name;
          img.loading = 'lazy';
          img.dataset.uni = String(character.iconKey || character.id);
          thumb.replaceChildren(img);
          this.iconObserver?.observe(img);
        } else {
          const span = document.createElement('span');
          span.className = 'thumbnail-placeholder';
          span.textContent = '全';
          thumb.replaceChildren(span);
        }
      }
      if (tab === 'favorites' || favorites?.has(character.id)) card.classList.add('is-favorite');
      host.append(card);
    }
  }

  setBusy(_busy: boolean) {}

  renderRole(character: any, _library: any) {
    if (this.destroyed) return;
    this.activeCharacter = character;
    queueMicrotask(() => { if (!this.destroyed) this.enhanceRole(character); });
  }

  private listen(el: HTMLElement, type: string, handler: (e: any) => void, capture = false) {
    el.addEventListener(type, handler, capture);
    this.cleanups.push(() => el.removeEventListener(type, handler, capture));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeCharacter = null;
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    for (const dispose of this.cleanups.splice(0)) { try { dispose(); } catch { /* ignore */ } }
    this.boundElements.clear();
  }

  private resolveCgItem(item: any): Promise<any> {
    if (!item) return Promise.reject(new Error('无 CG'));
    const kind = item.kind === 'cgicon' ? 'cgicon' : 'bg';
    return this.resolveMedia(kind, item.tag).then(res => {
      item.file = res.file;
      return res.file;
    });
  }

  private openImageModal(title: string, file: string) {
    if ($('image-title')) $('image-title').textContent = title;
    const img = $('cg-image') as HTMLImageElement | null;
    if (img) img.src = assetUrl(this.api.asset(''), file);
    const dlg = $('image-dialog') as HTMLDialogElement | null;
    if (dlg && !dlg.open) dlg.showModal();
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    // Icons in header.
    const iconImg = $('role-icon') as HTMLImageElement | null;
    if (iconImg && character.id !== 'main') {
      const gid = String(character.iconKey || character.id);
      if (iconImg.dataset.rezIcon !== gid) {
        iconImg.dataset.rezIcon = gid;
        this.resolveMedia('icon', gid).then(res => {
          if (!this.destroyed && this.activeCharacter?.id === character.id && res?.file) iconImg.src = assetUrl(this.api.asset(''), res.file);
        }).catch(() => {});
      }
    }

    // Static CG gallery: lazy-resolve thumbnails & open full local/resolved image on click.
    this.cgObserver?.disconnect();
    this.cgObserver = null;
    const media = $('role-media');
    if (media) {
      const cg = character.cg || [];
      const children = Array.from(media.children);
      for (let i = 0; i < children.length; i++) {
        const btn = children[i] as HTMLButtonElement;
        const item = cg[i];
        if (!item) continue;
        btn.dataset.cgIndex = String(i);
        const img = btn.querySelector('img') as HTMLImageElement | null;
        if (!img) continue;
        this.cgObserver = this.cgObserver || new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this.cgObserver?.unobserve(entry.target);
            const b = entry.target as HTMLButtonElement;
            const idx = Number(b.dataset.cgIndex);
            const it = (this.activeCharacter?.cg || [])[idx];
            const targetImg = b.querySelector('img') as HTMLImageElement | null;
            if (!it || !targetImg) continue;
            this.resolveCgItem(it).then(file => {
              if (!this.destroyed) targetImg.src = assetUrl(this.api.asset(''), file);
            }).catch(() => {});
          }
        }, { rootMargin: '240px' });
        this.cgObserver.observe(btn);
      }
      if (!this.boundElements.has(media)) {
        this.boundElements.add(media);
        this.listen(media, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const item = ch?.cg?.[Number(btn.dataset.cgIndex)];
          if (!item) return;
          this.resolveCgItem(item)
            .then(file => this.openImageModal(`${ch.name} · ${item.label || item.tag}`, file))
            .catch(err => console.warn('[rezoriri] cg resolve failed', item.tag, err));
        }, true);
      }
    }

    // Voices: resolve voice tag to local m4a before shell plays it.
    const voicesEl = $('role-voices');
    if (voicesEl) {
      const voices = character.voices || [];
      const choiceBtns = Array.from(voicesEl.querySelectorAll<HTMLElement>('.voice-choice'));
      for (let i = 0; i < choiceBtns.length; i++) {
        const item = voices[i];
        if (item) choiceBtns[i].dataset.voiceTag = item.tag;
      }
      if (!this.boundElements.has(voicesEl)) {
        this.boundElements.add(voicesEl);
        this.listen(voicesEl, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const tag = btn.dataset.voiceTag || ch?.voices?.[0]?.tag;
          if (!tag) return;
          const voiceTitle = $('role-voice-title');
          const audition = $('role-voice-player') as HTMLAudioElement | null;
          for (const b of voicesEl.querySelectorAll('.voice-choice')) b.classList.toggle('is-playing', b === btn);
          btn.classList.add('is-loading');
          this.resolveMedia('voice', tag).then(res => {
            btn.classList.remove('is-loading');
            if (this.destroyed || !audition) return;
            if (voiceTitle) voiceTitle.textContent = btn.textContent || '角色语音';
            audition.src = assetUrl(this.api.asset(''), res.file);
            audition.play().catch(() => {});
          }).catch(err => {
            btn.classList.remove('is-loading');
            if (voiceTitle) voiceTitle.textContent = `语音拉取失败：${err?.message || err}`;
          });
        }, true);
      }
    }
  }
}
