import { makeMediaResolver, assetUrl } from './spine41.ts';

interface RoleItem {
  id: string;
  name?: string;
  nameZh?: string;
  icon?: string;
  iconKey?: string;
  storyCount?: number;
  cg?: Array<{ id: string; label?: string; file: string; key?: string }>;
  voices?: Array<{ id: string; label: string; group?: string; tag: string; file: string }>;
  voiceKeys?: string[];
  motions?: Array<{ label?: string }>;
  collected?: boolean;
}

export class AgentXCatalogView {
  api: Record<string, unknown> & { characterCard?: (c: RoleItem) => HTMLElement; asset?: (p: string) => string };
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  activeCharacter: RoleItem | null = null;
  token = 0;
  roleAbort = new AbortController();
  cleanups: Array<() => void> = [];

  constructor(api: AgentXCatalogView['api']) {
    this.api = api || {};
    this.assetRoot = typeof api?.asset === 'function' ? api.asset('') : '/games/agentx/library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);
  }

  asset(file: string): string {
    if (typeof this.api.asset === 'function') return this.api.asset(file);
    return assetUrl(this.assetRoot, file);
  }

  renderCatalog(host: HTMLElement, items: RoleItem[], opts: { favorites?: Set<string> } = {}): void {
    if (this.iconObserver) { this.iconObserver.disconnect(); this.iconObserver = null; }
    host.replaceChildren();
    for (const character of items || []) {
      if (typeof this.api.characterCard !== 'function') continue;
      const card = this.api.characterCard(character);
      const thumb = card.querySelector('.character-thumbnail');
      const small = card.querySelector('.character-caption small');
      if (small) {
        const parts: string[] = [];
        if (character.nameZh && character.nameZh !== character.name) parts.push(character.nameZh);
        if (character.id === 'main') parts.push('全 360 篇剧本');
        else {
          if (character.storyCount != null) parts.push(`${character.storyCount} 篇剧情`);
          if (character.motions?.length) parts.push(`${character.motions.filter(m => /动态 CG/.test(m.label || '')).length || character.motions.length} 段视频`);
        }
        if (character.collected) parts.push('已缓存');
        if (parts.length) small.textContent = parts.join(' · ');
      }
      if (thumb && character.id !== 'main') {
        const badge = thumb.querySelector('.dynamic-badge');
        const img = document.createElement('img');
        img.alt = character.name || character.id;
        img.loading = 'lazy';
        img.style.cssText = 'display:none;position:absolute;inset:0;width:100%;height:100%;object-fit:cover;';
        (thumb as HTMLElement).style.position = 'relative';
        img.dataset.axIconKey = character.iconKey || character.id;
        thumb.appendChild(img);
        if (badge) thumb.appendChild(badge);
      }
      if (opts.favorites?.has(character.id)) card.classList.add('is-favorite');
      host.appendChild(card);
    }

    const loadThumb = (img: HTMLImageElement) => {
      if (img.dataset.axLoading === '1') return;
      img.dataset.axLoading = '1';
      const key = img.dataset.axIconKey;
      if (!key) return;
      this.resolveMedia('icon', key).then(r => {
        if (img.isConnected && 'file' in r && r.file) {
          img.src = this.asset(r.file);
          img.style.display = 'block';
          img.dataset.axDone = '1';
        }
      }).catch(e => {
        img.dataset.axErr = e instanceof Error ? e.message : String(e);
      });
    };
    this.iconObserver = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const img = e.target as HTMLImageElement;
        this.iconObserver?.unobserve(img);
        loadThumb(img);
      }
    }, { rootMargin: '300px' });
    let idx = 0;
    for (const img of host.querySelectorAll<HTMLImageElement>('img[data-ax-icon-key]')) {
      idx++;
      if (idx <= 24) loadThumb(img);
      else if (this.iconObserver) this.iconObserver.observe(img);
    }
  }

  setBusy(_busy: boolean): void {}

  renderRole(character: RoleItem, _library: unknown): void {
    this.activeCharacter = character;
    this.roleAbort.abort();
    this.roleAbort = new AbortController();
    const myToken = ++this.token;
    queueMicrotask(() => {
      if (this.token !== myToken) return;
      this.enhanceRole(character, this.roleAbort.signal);
      setTimeout(() => {
        if (this.token === myToken) this.enhanceRole(character, this.roleAbort.signal);
      }, 140);
    });
  }

  enhanceRole(character: RoleItem, signal: AbortSignal): void {
    // 1. Rich motion tab labels (instead of generic "动态 CG 1").
    const motionBox = document.getElementById('role-motions');
    if (motionBox && character.motions?.length) {
      const buttons = Array.from(motionBox.querySelectorAll<HTMLButtonElement>('button'));
      buttons.forEach((b, i) => {
        const lbl = character.motions?.[i]?.label;
        if (lbl && b.textContent !== lbl) b.textContent = lbl;
      });
    }

    // 2. Static CG gallery: resolve each key on demand and update item.file in place for native openImage.
    const mediaBox = document.getElementById('role-media');
    const cgItems = character.cg || [];
    if (mediaBox && cgItems.length) {
      const btns = Array.from(mediaBox.querySelectorAll<HTMLButtonElement>('button.role-image'));
      btns.forEach((btn, idx) => {
        const item = cgItems[idx];
        if (!item || btn.dataset.axBound === '1') return;
        btn.dataset.axBound = '1';
        const key = item.key || item.id.replace(/^cg-/, '');
        let ready = false;
        this.resolveMedia('image', key).then(r => {
          if (!('file' in r) || !r.file) return;
          ready = true;
          item.file = r.file;
          btn.dataset.axReady = '1';
          const img = btn.querySelector('img');
          if (img) img.src = this.asset(r.file);
          const cap = btn.querySelector('span');
          if (cap && item.label) cap.textContent = item.label;
        }).catch(() => {});
        btn.addEventListener('click', ev => {
          if (ready) return; // Native shell handler uses updated item.file.
          ev.preventDefault();
          ev.stopImmediatePropagation();
          this.resolveMedia('image', key).then(r => {
            if (!('file' in r) || !r.file) return;
            ready = true;
            item.file = r.file;
            btn.dataset.axReady = '1';
            const img = btn.querySelector('img');
            if (img) img.src = this.asset(r.file);
            const full = document.getElementById('cg-image') as HTMLImageElement | null;
            const title = document.getElementById('image-title');
            const dlg = document.getElementById('image-dialog') as HTMLDialogElement | null;
            if (full) full.src = this.asset(r.file);
            if (title) title.textContent = `${character.name || ''} · ${item.label || 'CG'}`;
            if (dlg && !dlg.open) dlg.showModal();
          }).catch(() => {});
        }, { capture: true, signal });
      });
    }

    // 3. Grouped voice buttons wired to media-resolve (click to stream & cache m4a).
    const voiceBox = document.getElementById('role-voices');
    const voices = character.voices || [];
    if (voiceBox && voices.length) {
      const firstBtn = voiceBox.querySelector('button');
      if (voiceBox.dataset.axRendered === '1' && firstBtn?.dataset.axTag) return;
      voiceBox.dataset.axRendered = '1';
      voiceBox.replaceChildren();
      const groups = new Map<string, typeof voices>();
      for (const v of voices) {
        const g = v.group || '角色语音';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g)!.push(v);
      }
      const countEl = document.getElementById('role-voice-count');
      if (countEl) countEl.textContent = String(voices.length);
      for (const [gName, list] of groups) {
        const section = document.createElement('section');
        section.className = 'voice-category';
        const h3 = document.createElement('h3');
        h3.textContent = `${gName} (${list.length})`;
        const listEl = document.createElement('div');
        listEl.className = 'voice-category-list';
        section.append(h3, listEl);
        for (const item of list) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'voice-choice ax-voice-btn';
          b.dataset.axTag = item.tag;
          b.dataset.voiceTag = item.tag;
          b.dataset.voiceFile = item.file;
          b.setAttribute('aria-pressed', 'false');
          b.setAttribute('aria-label', `播放角色语音：${item.label}`);
          const marker = document.createElement('span');
          marker.className = 'voice-symbol';
          marker.setAttribute('aria-hidden', 'true');
          marker.textContent = '▷';
          const label = document.createElement('span');
          label.className = 'voice-label';
          label.textContent = item.label;
          b.append(marker, label);
          b.title = item.tag;
          b.addEventListener('click', () => this.playVoice(item, b, voiceBox), { signal });
          listEl.append(b);
        }
        voiceBox.append(section);
      }
    }
  }

  playVoice(item: { tag: string; label: string; file: string }, btn: HTMLButtonElement, voiceBox: HTMLElement): void {
    btn.dataset.loading = '1';
    this.resolveMedia('voice', item.tag).then(r => {
      delete btn.dataset.loading;
      if (!('file' in r) || !r.file) return;
      item.file = r.file;
      const url = this.asset(r.file);
      const player = document.getElementById('role-voice-player') as HTMLAudioElement | null;
      const title = document.getElementById('role-voice-title');
      for (const b of voiceBox.querySelectorAll('.voice-choice')) b.setAttribute('aria-pressed', String(b === btn));
      if (title) { title.textContent = `${item.label} · ${item.tag}`; title.hidden = false; }
      if (player) {
        player.hidden = false;
        player.src = url;
        player.dataset.axTag = item.tag;
        player.load();
        player.play().catch(() => {});
      }
    }).catch(() => {
      delete btn.dataset.loading;
    });
  }

  destroy(): void {
    this.token++;
    this.activeCharacter = null;
    this.roleAbort.abort();
    if (this.iconObserver) { this.iconObserver.disconnect(); this.iconObserver = null; }
    for (const fn of this.cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
  }
}
