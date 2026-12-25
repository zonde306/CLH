import { makeMediaResolver } from './spine-common.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class TechCronossCatalogView {
  api: any;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  batchObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  destroyed = false;
  cleanups: Array<() => void> = [];
  boundElements = new Set<HTMLElement>();
  videoDialog: HTMLDialogElement | null = null;
  videoEl: HTMLVideoElement | null = null;
  posterCache = new Map<string, string>();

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
        this.resolveMedia('icon', uni).then(res => { if (!this.destroyed) el.src = this.api.asset(res.file); }).catch(() => {});
      }
    }, { rootMargin: '250px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.batchObserver?.disconnect();
    this.iconObserver?.disconnect();
    host.parentElement?.querySelectorAll('.tcx-load-sentinel').forEach(el => el.remove());
    host.replaceChildren();
    let rendered = 0;
    const renderBatch = () => {
      const batch = items.slice(rendered, rendered + 100);
      for (const character of batch) {
        const card = this.api.characterCard(character);
        const thumb = card.querySelector('.character-thumbnail');
        const caption = card.querySelector('.character-caption small');
        if (caption && character.id !== 'main') {
          const parts: string[] = [];
          if (character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
          if (character.cg?.length) parts.push(`${character.cg.length} CG`);
          caption.textContent = parts.join(' · ') || caption.textContent;
        }
        if (thumb) {
          if (character.id !== 'main' && character.iconUni) {
            const img = document.createElement('img');
            img.alt = character.name;
            img.loading = 'lazy';
            img.dataset.uni = character.iconUni;
            thumb.replaceChildren(img);
            this.iconObserver?.observe(img);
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
      rendered += batch.length;
    };
    const sentinel = document.createElement('div');
    sentinel.className = 'tcx-load-sentinel';
    sentinel.textContent = items.length > 100 ? '向下滚动加载更多…' : '';
    this.batchObserver = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) renderBatch();
    }, { rootMargin: '400px' });
    renderBatch();
    if (rendered < items.length) {
      host.parentElement?.append(sentinel);
      this.batchObserver.observe(sentinel);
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
    this.boundElements.add(el);
    this.cleanups.push(() => el.removeEventListener(type, handler, capture));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeCharacter = null;
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    this.batchObserver?.disconnect();
    for (const dispose of this.cleanups.splice(0)) { try { dispose(); } catch { /* ignore */ } }
    this.boundElements.clear();
    for (const el of document.querySelectorAll('.tcx-load-sentinel')) el.remove();
    this.closeVideoDialog();
  }

  private ensureVideoDialog() {
    if (this.videoDialog) return;
    const dlg = document.createElement('dialog');
    dlg.className = 'tcx-video-dialog';
    dlg.innerHTML = '<div class="tcx-video-head"><strong></strong><button type="button" class="secondary-button">关闭</button></div><video controls loop playsinline></video>';
    dlg.querySelector('button')!.addEventListener('click', () => this.closeVideoDialog());
    dlg.addEventListener('close', () => { try { this.videoEl?.pause(); } catch { /* ignore */ } });
    document.body.append(dlg);
    this.videoDialog = dlg;
    this.videoEl = dlg.querySelector('video');
  }

  private closeVideoDialog() {
    if (!this.videoDialog) return;
    try { this.videoEl?.pause(); this.videoEl?.removeAttribute('src'); this.videoEl?.load(); } catch { /* ignore */ }
    if (this.videoDialog.open) this.videoDialog.close();
    this.videoDialog.remove();
    this.videoDialog = null;
    this.videoEl = null;
  }

  private async videoPoster(usmKey: string): Promise<string | null> {
    if (this.posterCache.has(usmKey)) return this.posterCache.get(usmKey)!;
    try {
      const res = await this.resolveMedia('movie', usmKey);
      const src = this.api.asset(res.file);
      const dataUrl = await new Promise<string | null>(resolve => {
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'metadata';
        let done = false;
        const finish = (val: string | null) => { if (!done) { done = true; v.removeAttribute('src'); resolve(val); } };
        v.onloadeddata = () => { try { v.currentTime = Math.min(1.5, (v.duration || 2) * 0.25); } catch { finish(null); } };
        v.onseeked = () => {
          try {
            const c = document.createElement('canvas');
            c.width = 320; c.height = Math.round(320 * (v.videoHeight || 360) / (v.videoWidth || 640));
            c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
            finish(c.toDataURL('image/jpeg', 0.8));
          } catch { finish(null); }
        };
        v.onerror = () => finish(null);
        setTimeout(() => finish(null), 8000);
        v.src = src;
      });
      if (dataUrl) this.posterCache.set(usmKey, dataUrl);
      return dataUrl;
    } catch { return null; }
  }

  private showCgItem(ch: any, item: any) {
    if (!item) return;
    if (item.kind === 'video') {
      this.ensureVideoDialog();
      this.resolveMedia('movie', item.key).then(res => {
        if (this.destroyed || !this.videoEl || !this.videoDialog) return;
        this.videoDialog.querySelector('strong')!.textContent = `${ch.name} · ${item.label || '剧情动画'}`;
        this.videoEl.src = this.api.asset(res.file);
        if (!this.videoDialog.open) this.videoDialog.showModal();
        this.videoEl.play().catch(() => {});
      }).catch(err => console.warn('[tcx] movie failed', item.key, err));
      return;
    }
    this.resolveMedia('ev', item.key).then(res => {
      if (this.destroyed) return;
      item.file = res.file;
      $('image-title').textContent = `${ch.name} · ${item.label || item.key}`;
      ($('cg-image') as HTMLImageElement).src = this.api.asset(res.file);
      const dlg = $('image-dialog') as HTMLDialogElement;
      if (dlg && !dlg.open) dlg.showModal();
    }).catch(err => console.warn('[tcx] cg failed', item.key, err));
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    this.cgObserver?.disconnect();
    this.cgObserver = null;
    const media = $('role-media');
    if (media) {
      const cg = character.cg || [];
      const children = Array.from(media.children);
      for (let cIdx = 0; cIdx < children.length; cIdx++) {
        const btn = children[cIdx] as HTMLButtonElement;
        const idx = cIdx;
        const item = cg[idx];
        if (!item) continue;
        btn.dataset.cgIndex = String(idx);
        const caption = btn.querySelector('.gallery-caption');
        const label = item.label || item.key || '';
        const shortLabel = label.length > 26 ? `${label.slice(0, 24)}…` : label;
        if (caption) caption.textContent = `${idx + 1}. ${item.kind === 'video' ? '🎬 ' : ''}${shortLabel}`;
        const img = btn.querySelector('img') as HTMLImageElement | null;
        if (!img) continue;
        if (item.file) { img.src = this.api.asset(item.file); continue; }
        img.removeAttribute('src');
        img.alt = label;
        if (!this.cgObserver) {
          this.cgObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              this.cgObserver?.unobserve(entry.target);
              const b = entry.target as HTMLButtonElement;
              const idx2 = Number(b.dataset.cgIndex);
              const it = (this.activeCharacter?.cg || [])[idx2];
              const targetImg = b.querySelector('img') as HTMLImageElement | null;
              if (!it || !targetImg) continue;
              if (it.kind === 'video') {
                this.videoPoster(it.key).then(url => { if (url && !this.destroyed) targetImg.src = url; });
              } else {
                this.resolveMedia('ev', it.key).then(res => {
                  if (this.destroyed) return;
                  it.file = res.file;
                  targetImg.src = this.api.asset(res.file);
                }).catch(() => {});
              }
            }
          }, { rootMargin: '240px' });
        }
        this.cgObserver.observe(btn);
      }
      if (!this.boundElements.has(media)) {
        this.listen(media, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          this.showCgItem(ch, ch?.cg?.[Number(btn.dataset.cgIndex)]);
        }, true);
      }
    }

    const voicesEl = $('role-voices');
    if (voicesEl) {
      const voices = character.voices || [];
      const choiceBtns = Array.from(voicesEl.querySelectorAll<HTMLElement>('.voice-choice'));
      for (let i = 0; i < choiceBtns.length; i++) {
        const item = voices[i];
        if (item) choiceBtns[i].dataset.voiceTag = item.tag;
      }
      if (!this.boundElements.has(voicesEl)) {
        this.listen(voicesEl, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const tag = btn.dataset.voiceTag;
          const item = this.activeCharacter?.voices?.find((v: any) => v.tag === tag);
          if (!item || !tag) return;
          this.resolveMedia('voice', tag).then(res => {
            if (this.destroyed) return;
            const player = $('role-voice-player') as HTMLAudioElement;
            const title = $('role-voice-title');
            if (title) { title.textContent = item.text || item.label || tag; title.hidden = false; }
            for (const choice of voicesEl.querySelectorAll<HTMLElement>('.voice-choice')) choice.setAttribute('aria-pressed', String(choice === btn));
            player.hidden = false;
            player.preload = 'auto';
            player.src = this.api.asset(res.file);
            player.load();
            player.play().catch(() => {});
          }).catch(err => console.warn('[tcx] voice failed', tag, err));
        }, true);
      }
    }
  }
}
