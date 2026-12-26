import { makeMediaResolver, assetUrl } from './media.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class AllianceSagesCatalogView {
  api: any;
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  destroyed = false;
  cleanups: Array<() => void> = [];
  boundElements = new Set<HTMLElement>();

  constructor(api: any) {
    this.api = api;
    this.assetRoot = api.asset('');
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const el = entry.target as HTMLImageElement;
        const key = el.dataset.iconKey;
        if (!key) continue;
        this.resolveMedia('icon', key)
          .then(res => { if (!this.destroyed && el.dataset.iconKey === key) el.src = assetUrl(this.assetRoot, String(res.file)); })
          .catch(() => {});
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
        if (character.cv) parts.push(`CV:${character.cv}`);
        parts.push(`${character.cg?.length || 0} CG`);
        if (character.motions?.length) parts.push(`${character.motions.length} 动态`);
        caption.textContent = parts.join(' · ');
      }
      if (thumb) {
        const img = document.createElement('img');
        img.alt = character.name;
        img.loading = 'lazy';
        img.style.cssText = 'width:100%;height:100%;object-fit:cover;';
        img.dataset.iconKey = String(character.iconKey || character.id || '1001');
        thumb.replaceChildren(img);
        this.iconObserver?.observe(img);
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

  private openImageModal(title: string, file: string) {
    const titleEl = $('image-title');
    if (titleEl) titleEl.textContent = title;
    const img = $('cg-image') as HTMLImageElement | null;
    if (img) img.src = assetUrl(this.assetRoot, file);
    const dlg = $('image-dialog') as HTMLDialogElement | null;
    if (dlg && !dlg.open) dlg.showModal();
  }

  private activePortraitSlot(character: any) {
    const forms = $('portrait-forms') as HTMLElement | null;
    const activeBtn = forms?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    const phase = activeBtn?.id ? activeBtn.id.replace(/^portrait-form-/, '') : '';
    const slots = character.portraits || [];
    return slots.find((s: any) => s.phase === phase) || slots.find((s: any) => !s.model && s.u) || null;
  }

  private async fixPngPortrait(character: any) {
    const art = $('role-art') as HTMLImageElement | null;
    if (!art || !character || this.activeCharacter !== character) return;
    const slot = this.activePortraitSlot(character);
    if (!slot || slot.model || !slot.u) return;
    // Only override when the local file is missing on disk or naturalWidth failed.
    const isBroken = art.complete && art.naturalWidth === 0;
    const matchesLocal = art.src.includes(slot.file);
    if (!slot.downloaded || isBroken || matchesLocal) {
      try {
        const res = await this.resolveMedia('tachie', String(slot.u));
        if (this.destroyed || this.activeCharacter !== character) return;
        const currentSlot = this.activePortraitSlot(character);
        if (currentSlot?.phase === slot.phase) art.src = assetUrl(this.assetRoot, String(res.file));
      } catch { /* ignore */ }
    }
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    const iconImg = $('role-icon') as HTMLImageElement | null;
    if (iconImg && character.id !== 'main') {
      const key = String(character.iconKey || character.id);
      this.resolveMedia('icon', key).then(res => {
        if (!this.destroyed && this.activeCharacter?.id === character.id) iconImg.src = assetUrl(this.assetRoot, String(res.file));
      }).catch(() => {});
    }

    const art = $('role-art') as HTMLImageElement | null;
    if (art) {
      art.addEventListener('error', () => { void this.fixPngPortrait(character); });
      void this.fixPngPortrait(character);
    }
    const forms = $('portrait-forms');
    if (forms && !this.boundElements.has(forms)) {
      this.boundElements.add(forms);
      this.listen(forms, 'click', () => {
        setTimeout(() => { void this.fixPngPortrait(character); }, 0);
      });
    }

    // CG gallery: lazy thumbnails + on-demand full-res open in image dialog.
    const media = $('role-media');
    if (media) {
      this.cgObserver?.disconnect();
      this.cgObserver = null;
      const cg = character.cg || [];
      const children = Array.from(media.children);
      const ensureObs = () => {
        if (!this.cgObserver) {
          this.cgObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              this.cgObserver?.unobserve(entry.target);
              const b = entry.target as HTMLElement;
              const idx = Number(b.dataset.cgIndex);
              const it = this.activeCharacter?.cg?.[idx];
              const targetImg = b.querySelector('img') as HTMLImageElement | null;
              if (!it || !targetImg || !it.u) continue;
              this.resolveMedia('cg', String(it.u)).then(res => {
                if (!this.destroyed) { it.file = res.file; targetImg.src = assetUrl(this.assetRoot, String(res.file)); }
              }).catch(() => {});
            }
          }, { rootMargin: '240px' });
        }
        return this.cgObserver;
      };
      for (let i = 0; i < children.length; i++) {
        const btn = children[i] as HTMLButtonElement;
        if (!cg[i]) continue;
        btn.dataset.cgIndex = String(i);
        ensureObs().observe(btn);
      }
      if (!this.boundElements.has(media)) {
        this.boundElements.add(media);
        this.listen(media, 'click', e => {
          const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
          if (!btn || !this.activeCharacter) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const item = ch.cg?.[Number(btn.dataset.cgIndex)];
          if (!item) return;
          const u = item.u || item.file;
          const kind = item.u ? 'cg' : 'tachie';
          const lookup = item.u ? String(u) : String(item.u || item.name || '');
          if (!item.u) return;
          this.resolveMedia(kind, lookup || String(u))
            .then(res => {
              item.file = res.file;
              this.openImageModal(`${ch.name} · ${item.label || item.name || ''}`, String(res.file));
            })
            .catch(err => console.warn('[alliancesages] cg resolve failed', err));
        }, true);
      }
    }

    // Voices: resolve m4a on demand on click.
    const voicesEl = $('role-voices');
    if (voicesEl) {
      const voiceBtns = voicesEl.querySelectorAll<HTMLElement>('.voice-choice');
      voiceBtns.forEach((btn, i) => { btn.dataset.voiceIndex = String(i); });
      if (!this.boundElements.has(voicesEl)) {
        this.boundElements.add(voicesEl);
        this.listen(voicesEl, 'click', e => {
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLButtonElement | null;
          if (!btn || !this.activeCharacter) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const item = ch.voices?.[Number(btn.dataset.voiceIndex || 0)] || ch.voices?.[0];
          if (!item) return;
          const u = String(item.u || '');
          const audition = $('role-voice-player') as HTMLAudioElement | null;
          const titleEl = $('role-voice-title');
          for (const b of voicesEl.querySelectorAll('.voice-choice')) b.setAttribute('aria-pressed', String(b === btn));
          if (titleEl) { titleEl.textContent = item.label || item.name || '角色语音'; titleEl.hidden = false; }
          const apply = (src: string) => {
            if (!audition || this.destroyed) return;
            audition.hidden = false;
            audition.src = src;
            audition.play().catch(() => {});
          };
          if (item.downloaded && !u) apply(assetUrl(this.assetRoot, String(item.file)));
          else {
            const lookup = u || String(item.name || '');
            if (!lookup) return;
            this.resolveMedia('voice', lookup).then(res => {
              item.file = res.file; item.downloaded = true;
              apply(assetUrl(this.assetRoot, String(res.file)));
            }).catch(err => {
              if (titleEl) titleEl.textContent = `语音拉取失败：${err?.message || err}`;
            });
          }
        }, true);
      }
    }
  }
}
