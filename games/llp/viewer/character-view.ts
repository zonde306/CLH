import { makeMediaResolver } from './story-player.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class LlpCatalogView {
  api: any;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  portraitToken = 0;
  destroyed = false;
  cleanups: Array<() => void> = [];
  boundElements = new Set<HTMLElement>();
  portraitVideo: HTMLVideoElement | null = null;

  constructor(api: any) {
    this.api = api;
    this.resolveMedia = makeMediaResolver(api.asset(''));
    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const el = entry.target as HTMLImageElement;
        const uni = el.dataset.iconUni;
        if (!uni) continue;
        this.resolveMedia('icon', uni).then(res => {
          if (!this.destroyed) { el.src = this.api.asset(res.file); el.dataset.loaded = '1'; }
        }).catch(() => {});
      }
    }, { rootMargin: '300px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.hidePortraitVideo();
    this.iconObserver?.disconnect();
    host.replaceChildren();
    for (const character of items) {
      const card = this.api.characterCard(character);
      const thumb = card.querySelector('.character-thumbnail');
      const caption = card.querySelector('.character-caption small');
      if (caption) {
        const parts: string[] = [];
        if (character.rarityLabel && character.id !== 'main') parts.push(character.rarityLabel);
        if (character.id !== 'main' && character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
        if (character.collected) parts.push('已保存资源');
        if (parts.length) caption.textContent = parts.join(' · ');
      }
      if (thumb) {
        if (character.id !== 'main' && character.iconKey) {
          const img = document.createElement('img');
          img.alt = character.name;
          img.loading = 'lazy';
          img.dataset.iconUni = String(character.iconKey);
          if (character.icon) { img.src = this.api.asset(character.icon); img.dataset.loaded = '1'; }
          thumb.replaceChildren(img);
          if (!character.icon) this.iconObserver?.observe(img);
        } else if (character.id === 'main') {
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
    queueMicrotask(() => { if (!this.destroyed && this.activeCharacter === character) this.enhanceRole(character); });
  }

  private listen(el: HTMLElement, type: string, handler: (e: any) => void, capture = false) {
    el.addEventListener(type, handler, capture);
    this.boundElements.add(el);
    this.cleanups.push(() => el.removeEventListener(type, handler, capture));
  }

  ensurePortraitVideo(): HTMLVideoElement {
    if (this.portraitVideo && this.portraitVideo.isConnected) return this.portraitVideo;
    const stage = $('role-portrait-stage');
    stage.style.position = 'relative';
    const video = document.createElement('video');
    video.className = 'llp-portrait-video';
    video.autoplay = true; video.loop = true; video.muted = true; video.playsInline = true;
    video.hidden = true;
    video.dataset.llpPortraitVideo = '1';
    stage.append(video);
    this.portraitVideo = video;
    return video;
  }

  hidePortraitVideo() {
    if (this.portraitVideo) {
      this.portraitVideo.hidden = true;
      try { this.portraitVideo.pause(); } catch { /* ignore */ }
    }
  }

  async showPortrait(character: any, slot: any) {
    if (!slot) { this.hidePortraitVideo(); return; }
    const token = ++this.portraitToken;
    try {
      const res = await this.resolveMedia('actor', slot.u);
      if (this.destroyed || this.activeCharacter !== character || token !== this.portraitToken) return;
      slot.file = res.file;
      if (res.video) slot.video = res.video;
      const art = $('role-art') as HTMLImageElement;
      const icon = $('role-icon') as HTMLImageElement;
      $('portrait-flower').hidden = true;
      $('portrait-label').textContent = slot.label || character.name;

      if (res.video) {
        const video = this.ensurePortraitVideo();
        video.poster = this.api.asset(res.file);
        if (video.dataset.rel !== res.video) {
          video.dataset.rel = res.video;
          video.src = this.api.asset(res.video);
        }
        video.hidden = false;
        video.style.display = 'block';
        art.hidden = true;
        icon.hidden = true;
        video.play().catch(() => {});
      } else {
        this.hidePortraitVideo();
        art.src = this.api.asset(res.file);
        art.alt = `${character.name} · ${slot.label || '立绘'}`;
        art.hidden = false;
        icon.hidden = true;
      }
    } catch {
      if (this.destroyed || token !== this.portraitToken) return;
      this.hidePortraitVideo();
      const art = $('role-art') as HTMLImageElement;
      art.hidden = true;
      const icon = $('role-icon') as HTMLImageElement;
      if (character.iconKey) {
        icon.hidden = false;
        this.resolveMedia('icon', String(character.iconKey)).then(r => { icon.src = this.api.asset(r.file); }).catch(() => {});
      }
    }
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    const showCurrent = () => {
      const ch = this.activeCharacter;
      if (!ch || ch !== character || this.destroyed) return;
      const forms = $('portrait-forms');
      const portraits = character.portraits || [];
      const phase = forms?.dataset.phase;
      const slot = portraits.find((p: any) => p.phase === phase) || portraits[0];
      if (slot) this.showPortrait(ch, slot);
      else {
        this.hidePortraitVideo();
        if (ch.iconKey) {
          const icon = $('role-icon') as HTMLImageElement;
          icon.hidden = false;
          this.resolveMedia('icon', String(ch.iconKey)).then(r => { icon.src = this.api.asset(r.file); }).catch(() => {});
        }
      }
    };
    showCurrent();

    const forms = $('portrait-forms');
    if (forms && !this.boundElements.has(forms)) {
      this.listen(forms, 'click', () => queueMicrotask(showCurrent));
    }

    // CG gallery thumbnails and modal
    this.cgObserver?.disconnect();
    const media = $('role-media');
    if (media) {
      const cg = character.cg || [];
      Array.from(media.children).forEach((child, index) => {
        const btn = child as HTMLButtonElement;
        const item = cg[index];
        if (!item) return;
        btn.dataset.cgIndex = String(index);
        const caption = btn.querySelector('.gallery-caption');
        const label = item.label || item.u || `CG ${index + 1}`;
        if (caption) caption.textContent = `${index + 1}. ${label}`;
        const img = btn.querySelector('img') as HTMLImageElement | null;
        if (!img) return;
        if (item.file) {
          img.src = this.api.asset(item.file);
        } else {
          img.removeAttribute('src');
          if (!this.cgObserver) {
            this.cgObserver = new IntersectionObserver(entries => {
              for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                this.cgObserver?.unobserve(entry.target);
                const b = entry.target as HTMLButtonElement;
                const idx = Number(b.dataset.cgIndex);
                const targetItem = (this.activeCharacter?.cg || [])[idx];
                const targetImg = b.querySelector('img') as HTMLImageElement | null;
                if (!targetItem || !targetImg) continue;
                this.resolveMedia('cg', targetItem.u).then(res => {
                  if (this.destroyed) return;
                  targetItem.file = res.file;
                  targetImg.src = this.api.asset(res.file);
                }).catch(() => {});
              }
            }, { rootMargin: '300px' });
          }
          this.cgObserver.observe(btn);
        }
      });
      if (!this.boundElements.has(media)) {
        this.listen(media, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const item = ch?.cg?.[Number(btn.dataset.cgIndex)];
          if (!item) return;
          this.resolveMedia('cg', item.u).then(res => {
            if (this.destroyed) return;
            item.file = res.file;
            $('image-title').textContent = `${ch.name} · ${item.label || 'CG'}`;
            ($('cg-image') as HTMLImageElement).src = this.api.asset(res.file);
            const dlg = $('image-dialog') as HTMLDialogElement;
            if (!dlg.open) dlg.showModal();
          }).catch(err => console.warn('[llp] CG resolve failed', item.u, err));
        }, true);
      }
    }

    // Voices: buttons labelled with unique `label` text
    const voicesEl = $('role-voices');
    if (voicesEl) {
      if (!this.boundElements.has(voicesEl)) {
        this.listen(voicesEl, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const labelText = btn.querySelector('.voice-label')?.textContent?.trim() || '';
          const ch = this.activeCharacter;
          const item = ch?.voices?.find((v: any) => v.label === labelText);
          if (!item) return;
          const playFile = (file: string) => {
            if (this.destroyed) return;
            item.file = file;
            btn.dataset.voiceFile = file;
            const player = $('role-voice-player') as HTMLAudioElement;
            const title = $('role-voice-title');
            if (title) { title.textContent = item.label || labelText; title.hidden = false; }
            for (const choice of voicesEl.querySelectorAll<HTMLElement>('.voice-choice')) {
              choice.setAttribute('aria-pressed', String(choice === btn));
            }
            player.hidden = false;
            player.preload = 'auto';
            player.src = this.api.asset(file);
            player.load();
            player.play().catch(() => {});
          };
          if (item.file) { playFile(item.file); return; }
          this.resolveMedia('voice', item.tag).then(res => playFile(res.file))
            .catch(err => console.warn('[llp] voice resolve failed', item.tag, err));
        }, true);
      }
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeCharacter = null;
    this.portraitToken++;
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    if (this.portraitVideo) { this.portraitVideo.remove(); this.portraitVideo = null; }
    for (const dispose of this.cleanups.splice(0)) { try { dispose(); } catch { /* ignore */ } }
    this.boundElements.clear();
  }
}
