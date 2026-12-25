import { makeMediaResolver } from './story-player.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class TaimaninCatalogView {
  api: any;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  batchObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  portraitToken = 0;
  variantCache = new Map<string, string[]>();
  selectedVariants = new Map<string, string>();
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
        this.resolveMedia('icon', uni).then(res => { if (!this.destroyed) el.src = this.api.asset(res.file); }).catch(() => {});
      }
    }, { rootMargin: '250px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.batchObserver?.disconnect();
    this.iconObserver?.disconnect();
    host.parentElement?.querySelectorAll('.taimanin-load-sentinel').forEach(el => el.remove());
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
          if (character.cv) parts.push(`CV ${character.cv}`);
          if (character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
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
        if (tab === 'favorites' || favorites?.has(character.id)) {
          card.classList.add('is-favorite');
        }
        host.append(card);
      }
      rendered += batch.length;
    };
    const sentinel = document.createElement('div');
    sentinel.className = 'taimanin-load-sentinel';
    sentinel.textContent = items.length > 100 ? '向下滚动加载更多角色…' : '';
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
    this.portraitToken++;
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    this.batchObserver?.disconnect();
    this.iconObserver = null;
    this.cgObserver = null;
    this.batchObserver = null;
    for (const dispose of this.cleanups.splice(0)) { try { dispose(); } catch { /* ignore */ } }
    this.boundElements.clear();
    for (const el of document.querySelectorAll('.taimanin-load-sentinel')) el.remove();
    document.getElementById('taimanin-variants')?.remove();
  }

  private async resolveItem(item: any) {
    if (item.kind === 'sprite') return this.resolveMedia('sprite', item.spriteKey);
    return this.resolveMedia('ev', item.ev);
  }

  async showActor(character: any, slot: any, variantOverride?: string) {
    if (!slot) return;
    const token = ++this.portraitToken;
    const variant = variantOverride == null ? (this.selectedVariants.get(slot.actor) || '') : variantOverride;
    try {
      const res = await this.resolveMedia('actor', slot.actor, variant);
      if (this.destroyed || this.activeCharacter !== character || token !== this.portraitToken) return;
      slot.file = res.file;
      this.variantCache.set(slot.actor, res.variants || []);
      const art = $('role-art') as HTMLImageElement;
      const icon = $('role-icon') as HTMLImageElement;
      art.src = this.api.asset(res.file);
      art.alt = `${character.name} · ${slot.label || slot.actor}`;
      art.hidden = false;
      icon.hidden = true;
      $('portrait-flower').hidden = true;
      const suffix = variant && res.variants.includes(variant) ? ` · ${variant}` : '';
      $('portrait-label').textContent = `${slot.label || slot.actor}${suffix}`;
      this.renderVariantBar(character, slot, res.variants || []);
    } catch {
      if (this.destroyed || token !== this.portraitToken) return;
      const art = $('role-art') as HTMLImageElement;
      art.hidden = true;
      const icon = $('role-icon') as HTMLImageElement;
      if (character.iconUni) {
        icon.hidden = false;
        this.resolveMedia('icon', character.iconUni).then(r => { icon.src = this.api.asset(r.file); }).catch(() => {});
      }
    }
  }

  renderVariantBar(character: any, slot: any, variants: string[]) {
    const stage = $('role-portrait-stage');
    let bar = document.getElementById('taimanin-variants');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'taimanin-variants';
      bar.className = 'taimanin-variants';
      stage.append(bar);
    }
    bar.replaceChildren();
    const all = [slot.actor, ...variants.filter(v => v !== slot.actor)];
    if (all.length <= 1) { bar.hidden = true; return; }
    bar.hidden = false;
    const current = this.selectedVariants.get(slot.actor) || '';
    for (const v of all) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `taimanin-variant-btn${(current === v || (!current && v === slot.actor)) ? ' active' : ''}`;
      btn.textContent = v === slot.actor ? '默认立绘' : v;
      btn.addEventListener('click', e => {
        e.stopPropagation();
        this.selectedVariants.set(slot.actor, v === slot.actor ? '' : v);
        this.showActor(character, slot, v === slot.actor ? '' : v);
      });
      bar.append(btn);
    }
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    // Portrait
    if (!document.getElementById('taimanin-variants')) {
      const stage = $('role-portrait-stage');
      if (stage) {
        const bar = document.createElement('div');
        bar.id = 'taimanin-variants';
        bar.className = 'taimanin-variants';
        bar.hidden = true;
        stage.append(bar);
      }
    }
    const portraits = character.portraits || [];
    const forms = $('portrait-forms');
    const phase = forms?.dataset.phase;
    const slot = portraits.find((p: any) => p.phase === phase) || portraits[0];
    if (slot) {
      this.showActor(character, slot);
      if (forms && !this.boundElements.has(forms)) {
        this.listen(forms, 'click', () => {
          queueMicrotask(() => {
            if (this.destroyed) return;
            const ch = this.activeCharacter;
            if (!ch || ch !== character) return;
            const next = (ch.portraits || []).find((p: any) => p.phase === forms.dataset.phase) || ch.portraits[0];
            if (next) this.showActor(ch, next);
          });
        });
      }
    } else if (character.iconUni) {
      const icon = $('role-icon') as HTMLImageElement;
      icon.hidden = false;
      this.resolveMedia('icon', character.iconUni).then(r => { icon.src = this.api.asset(r.file); }).catch(() => {});
    }

    // CG gallery lazy thumbnails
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
        const label = item.label || item.ev || '';
        const shortLabel = label.length > 24 ? `${label.slice(0, 22)}…` : label;
        if (caption) caption.textContent = `${index + 1}. ${shortLabel}`;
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
                this.resolveItem(targetItem).then(res => {
                  if (this.destroyed) return;
                  targetItem.file = res.file;
                  targetImg.src = this.api.asset(res.file);
                }).catch(() => {});
              }
            }, { rootMargin: '260px' });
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
          this.resolveItem(item).then(res => {
            if (this.destroyed) return;
            item.file = res.file;
            $('image-title').textContent = `${ch.name} · ${item.label || item.ev || 'CG'}`;
            ($('cg-image') as HTMLImageElement).src = this.api.asset(res.file);
            const dlg = $('image-dialog') as HTMLDialogElement;
            if (!dlg.open) dlg.showModal();
          }).catch(() => {});
        }, true);
      }
    }

    // Voices
    const voicesEl = $('role-voices');
    if (voicesEl) {
      const voices = character.voices || [];
      Array.from(voicesEl.querySelectorAll('.voice-choice')).forEach((btn, index) => {
        const item = voices[index];
        if (!item) return;
        (btn as HTMLElement).dataset.voiceTag = item.tag;
      });
      if (!this.boundElements.has(voicesEl)) {
        this.listen(voicesEl, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const tag = btn.dataset.voiceTag;
          const ch = this.activeCharacter;
          const item = ch?.voices?.find((v: any) => v.tag === tag);
          if (!item) return;
          this.resolveMedia('voice', tag).then(res => {
            if (this.destroyed) return;
            item.file = res.file;
            btn.dataset.voiceFile = res.file;
            const player = $('role-voice-player') as HTMLAudioElement;
            const title = $('role-voice-title');
            if (title) { title.textContent = item.label || tag; title.hidden = false; }
            for (const choice of voicesEl.querySelectorAll<HTMLElement>('.voice-choice')) choice.setAttribute('aria-pressed', String(choice === btn));
            player.hidden = false;
            player.preload = 'auto';
            player.src = this.api.asset(res.file);
            player.load();
            player.play().catch(() => {});
          }).catch(err => console.warn('[taimanin] voice resolve failed', tag, err));
        }, true);
      }
    }
  }
}
