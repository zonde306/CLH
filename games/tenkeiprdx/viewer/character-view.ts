import { expressionLabel, findPlayerByContainer, mediaApiUrl, resolveImageBundle } from './player.ts';
import { roleContent } from './profile.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const isAggregate = (id: string) => id === 'main' || id === 'events';

export class TenkeiCatalogView {
  api: any;
  assetRoot: string;
  mediaApi: string;
  iconUrls = new Map<string, string>();
  iconPending = new Map<string, Promise<void>>();
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  currentCharacter: any = null;
  currentLibrary: any = null;
  currentCgList: any[] = [];
  currentVoiceList: any[] = [];
  pendingVoices = new Set<string>();
  storyFilterKey = 'all';
  modal: HTMLDivElement | null = null;
  modalBody: HTMLDivElement | null = null;
  importDefaultDir = '';
  importBusy = false;
  hooksInstalled = false;
  abortController = new AbortController();
  destroyed = false;

  constructor(api: any) {
    this.api = api;
    const probe = api.asset('__probe__');
    this.assetRoot = String(probe).replace(/__probe__$/, '');
    this.mediaApi = mediaApiUrl(this.assetRoot);
    this.iconObserver = new IntersectionObserver(entries => {
      if (this.destroyed) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target as HTMLImageElement;
        const rel = img.dataset.iconRel;
        if (rel) this.loadIconInto(img, rel);
        this.iconObserver?.unobserve(img);
      }
    }, { rootMargin: '300px' });

    this.cgObserver = new IntersectionObserver(entries => {
      if (this.destroyed) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const btn = entry.target as HTMLElement;
        const cg = this.currentCgList[Number(btn.dataset.cgIndex)];
        if (cg && !cg.file && cg.rel) this.resolveCgItem(cg).then(() => this.fillCgDom(btn, cg));
        this.cgObserver?.unobserve(btn);
      }
    }, { rootMargin: '400px' });

    this.installGlobalHooks();
  }

  installGlobalHooks() {
    const signal = this.abortController.signal;
    document.addEventListener('tkp-player-ready', event => {
      if (this.destroyed) return;
      const ev = event as CustomEvent;
      const player = ev.detail?.player;
      if (!player || player.container?.id !== 'role-portrait-motion') return;
      this.renderExprBar();
    }, { signal });
    document.addEventListener('tkp-animation-change', (event: Event) => {
      if (this.destroyed) return;
      const target = (event as CustomEvent).target as HTMLElement | null;
      if (target?.id === 'role-portrait-motion') this.highlightActiveExpr();
    }, { signal });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.iconObserver?.disconnect();
    this.iconObserver = null;
    this.cgObserver?.disconnect();
    this.cgObserver = null;
    clearTimeout((this as any).toastTimer);
    this.iconPending.clear();
    this.closeImportModal();
    this.modal?.remove();
    this.modal = null;
    this.modalBody = null;
  }

  ensureRoleHooks() {
    if (this.hooksInstalled) return;
    const voicesEl = document.getElementById('role-voices');
    const mediaEl = document.getElementById('role-media');
    const storiesEl = document.getElementById('role-stories');
    const filtersEl = document.getElementById('story-filters');
    const formsEl = document.getElementById('portrait-forms');

    const signal = this.abortController.signal;
    voicesEl?.addEventListener('click', event => { if (!this.destroyed) this.onVoiceClickCapture(event); }, { signal, capture: true });
    mediaEl?.addEventListener('click', event => { if (!this.destroyed) this.onCgClickCapture(event); }, { signal, capture: true });
    storiesEl?.addEventListener('click', event => { if (!this.destroyed) this.onStoryClickCapture(event); }, { signal, capture: true });
    filtersEl?.addEventListener('click', event => {
      if (this.destroyed) return;
      const btn = (event.target as HTMLElement).closest('button');
      if (!btn || !this.currentCharacter) return;
      const label = btn.textContent || '';
      const m = label.match(/\((\d+)\)$/);
      void m;
      queueMicrotask(() => {
        const allBtns = Array.from(filtersEl.querySelectorAll('button'));
        const idx = allBtns.indexOf(btn);
        if (idx <= 0) { this.storyFilterKey = 'all'; return; }
        const groups: string[] = [];
        const stories = roleContent(this.currentLibrary, this.currentCharacter).stories;
        for (const s of stories) {
          const key = s.category || '';
          if (!groups.includes(key)) groups.push(key);
        }
        this.storyFilterKey = groups[idx - 1] || 'all';
        this.markStoryButtons();
      });
    });
    formsEl?.addEventListener('click', () => {
      setTimeout(() => { if (!this.destroyed) this.renderExprBar(); }, 120);
      setTimeout(() => { if (!this.destroyed) this.renderExprBar(); }, 1200);
    }, { signal });
    this.hooksInstalled = true;
  }

  // ---------------- Catalog ----------------

  renderCatalog(catalog: HTMLElement, items: any[], opts: any) {
    this.ensureRoleHooks();
    const { favorites } = opts;
    catalog.dataset.layout = 'grid';
    catalog.classList.add('tkp-catalog-grid');
    catalog.replaceChildren();

    for (const character of items) {
      const card = el('div', `character-card tkp-card${isAggregate(character.id) ? ' tkp-card-agg' : ''}`);
      const open = el('button', 'character-open tkp-open');
      open.type = 'button';
      open.dataset.characterId = character.id;
      open.setAttribute('aria-label', `鉴赏 ${character.name}`);

      const thumb = el('span', 'character-thumbnail tkp-thumb');
      if (isAggregate(character.id)) {
        thumb.append(el('span', 'tkp-agg-glyph', character.id === 'main' ? '📖' : '🎭'));
      } else {
        const iconUrl = this.iconUrls.get(character.id);
        if (iconUrl || character.icon) {
          const img = el('img', 'tkp-card-img');
          img.alt = character.name;
          img.loading = 'lazy';
          img.src = iconUrl || this.api.asset(character.icon);
          thumb.append(img);
        } else {
          const img = el('img', 'tkp-card-img');
          img.alt = character.name;
          img.hidden = true;
          if (character.iconRel) {
            img.dataset.iconRel = character.iconRel;
            this.iconObserver?.observe(img);
          }
          thumb.append(img, el('span', 'thumbnail-placeholder', '⚔'));
        }
      }

      const caption = el('span', 'character-caption tkp-caption');
      caption.append(el('strong', '', character.name));
      const subParts: string[] = [];
      if (character.cv) subParts.push(`CV：${character.cv}`);
      else if (character.title && !isAggregate(character.id)) subParts.push(character.title);
      if (subParts.length) caption.append(el('small', 'tkp-card-sub', subParts.join(' · ')));

      const badgeLine = el('span', 'tkp-badges');
      if (isAggregate(character.id)) {
        badgeLine.append(el('span', 'tkp-badge tkp-badge-accent', `内置可播 ${character.storyCount || (character.stories || []).length} 篇`));
        badgeLine.append(el('span', 'tkp-badge', '点击阅读'));
      } else {
        const counts = [
          character.portraits?.length ? `立绘 ${character.portraits.length}` : '',
          character.motions?.length ? `动态 ${character.motions.length}` : '',
          character.cg?.length ? `CG ${character.cg.length}` : '',
          (character.stories || []).length ? `剧情 ${character.stories.length}${character.episodeTotal && character.episodeTotal > character.stories.length ? `/${character.episodeTotal}` : ''}` : '',
        ].filter(Boolean);
        for (const c of counts.slice(0, 4)) badgeLine.append(el('span', 'tkp-badge', c));
      }
      caption.append(badgeLine);
      open.append(thumb, caption);
      open.addEventListener('click', () => this.api.openRole(character));

      const star = el('button', `favorite-star tkp-star${favorites.has(character.id) ? ' is-fav' : ''}`, favorites.has(character.id) ? '★' : '☆');
      star.type = 'button';
      star.setAttribute('aria-label', `收藏 ${character.name}`);
      star.setAttribute('aria-pressed', String(favorites.has(character.id)));
      star.addEventListener('click', event => {
        event.stopPropagation();
        this.api.toggleFavorite(character.id);
      });
      card.append(open, star);
      catalog.append(card);
    }

    this.ensureCatalogToolbar(opts.library);
  }

  ensureCatalogToolbar(library: any) {
    let bar = document.getElementById('tkp-toolbar');
    if (!bar) {
      bar = el('div', 'tkp-toolbar');
      bar.id = 'tkp-toolbar';
      const left = el('div', 'tkp-toolbar-left');
      const importBtn = el('button', 'secondary-button tkp-btn-accent', '📥 导入已抓剧本');
      importBtn.type = 'button';
      importBtn.addEventListener('click', () => this.openImportModal());
      const note = el('span', 'tkp-toolbar-note', `内置 1,200+ 篇主线/支线剧情直接可看 · 立绘/CG/语音点击即自动解包 · 活动剧情可导入 collector 导出的 scene_*.bin`);
      left.append(importBtn, note);
      bar.append(left);
      const catalog = document.getElementById('catalog');
      catalog?.parentElement?.insertBefore(bar, catalog);
    }
    void library;
  }

  setBusy(_busy: boolean) {}

  // ---------------- Role page ----------------

  renderRole(character: any, library: any) {
    this.ensureRoleHooks();
    this.currentCharacter = character;
    this.currentLibrary = library;
    this.storyFilterKey = 'all';
    const cgKey = `cg-observer-reset-${character.id}`;
    this.cgObserver?.disconnect();
    void cgKey;
    queueMicrotask(() => {
      if (this.currentCharacter !== character || !document.getElementById('character-page')) return;
      if (document.getElementById('character-page')?.hidden) return;
      this.enhanceRole(character, library);
    });
  }

  enhanceRole(character: any, library: any) {
    const resources = roleContent(library, character);
    this.currentCgList = resources.cg || [];
    this.currentVoiceList = resources.voices || [];

    // Header description + artist slot -> CV & id info
    const desc = document.getElementById('role-description');
    if (desc) {
      desc.replaceChildren();
      const bits: string[] = [];
      if (character.cv) bits.push(`CV：${character.cv}`);
      if (character.rarity) bits.push(`★${character.rarity}`);
      if (character.title) bits.push(character.title);
      if (bits.length) desc.append(el('div', 'tkp-role-meta', bits.join('　·　')));
      if (character.intro) {
        const p = el('div', 'tkp-role-intro', String(character.intro).replace(/\\n/g, '\n'));
        desc.append(p);
      }
      if (!bits.length && !character.intro) desc.textContent = '立绘 / 动态 CG / 静态 CG / 语音均支持按需实时解包鉴赏';
    }
    const artists = document.getElementById('role-artists');
    if (artists) artists.textContent = isAggregate(character.id)
      ? '聚合剧本合集（含内置可直接播放章节）'
      : `角色编号：${character.id}${character.cv ? ` · CV：${character.cv}` : ''}`;

    // Quick download / update pack hint bar above portrait section
    const presentationPanel = document.getElementById('role-panel-presentation');
    if (presentationPanel && !document.getElementById('tkp-pack-bar')) {
      const bar = el('div', 'tkp-pack-bar');
      bar.id = 'tkp-pack-bar';
      const hint = el('span', 'tkp-pack-hint', '提示：立绘、动态 CG、静态 CG 与语音无需预先下载，直接点击即可自动从 CDN 拉取并缓存到本地。');
      bar.append(hint);
      const downloadBtn = el('button', 'secondary-button', '预下载本角色全部资源');
      downloadBtn.type = 'button';
      downloadBtn.addEventListener('click', () => this.triggerCollect(character.id, 'all'));
      const voiceBtn = el('button', 'secondary-button', '预下载语音包');
      voiceBtn.type = 'button';
      voiceBtn.addEventListener('click', () => this.triggerCollect(character.id, 'voices'));
      bar.append(downloadBtn, voiceBtn);
      presentationPanel.prepend(bar);
    }
    const oldPackBar = document.getElementById('tkp-pack-bar');
    if (oldPackBar) oldPackBar.hidden = isAggregate(character.id);

    // Static CG thumbnails
    const mediaEl = document.getElementById('role-media');
    if (mediaEl) {
      const buttons = Array.from(mediaEl.querySelectorAll<HTMLElement>('.role-image'));
      buttons.forEach((btn, i) => {
        const cg = this.currentCgList[i];
        if (!cg) return;
        btn.dataset.cgIndex = String(i);
        btn.classList.add('tkp-cg-item');
        const caption = btn.querySelector('.gallery-caption');
        if (caption) caption.textContent = cg.label || `CG ${i + 1}`;
        this.fillCgDom(btn, cg);
        if (!cg.file && cg.rel) this.cgObserver?.observe(btn);
      });
    }

    // Voices: append Japanese line text + mark pending tags
    const voicesEl = document.getElementById('role-voices');
    if (voicesEl) {
      const groups = new Map<string, any[]>();
      for (const v of this.currentVoiceList) {
        const g = v.group || '角色语音';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g)!.push(v);
      }
      const groupEls = Array.from(voicesEl.querySelectorAll<HTMLElement>('.voice-category'));
      groupEls.forEach((gEl, gi) => {
        const list = Array.from(groups.values())[gi] || [];
        const btns = Array.from(gEl.querySelectorAll<HTMLButtonElement>('.voice-choice'));
        btns.forEach((btn, bi) => {
          const item = list[bi];
          if (!item) return;
          btn.dataset.tkpTag = item.tag;
          btn.classList.toggle('tkp-voice-pending', !item.file);
          if (item.text) {
            let sub = btn.querySelector<HTMLElement>('.tkp-voice-text');
            if (!sub) {
              sub = el('small', 'tkp-voice-text');
              btn.append(sub);
            }
            sub.textContent = item.text;
            btn.title = item.text;
          }
        });
      });
    }

    // Story list: unlock buttons for non-downloaded stories to open import modal instead
    this.markStoryButtons();

    this.ensureExprBar();
    this.renderExprBar();
  }

  markStoryButtons() {
    if (!this.currentCharacter || !this.currentLibrary) return;
    const resources = roleContent(this.currentLibrary, this.currentCharacter);
    const allStories = resources.stories || [];
    let list = allStories;
    if (this.storyFilterKey !== 'all') list = allStories.filter((s: any) => (s.category || '') === this.storyFilterKey);
    const host = document.getElementById('role-stories');
    if (host) {
      let note = host.querySelector<HTMLElement>('.tkp-story-note');
      const total = Number(this.currentCharacter.episodeTotal || 0);
      const playable = allStories.filter((s: any) => s.downloaded !== false).length;
      if (!isAggregate(this.currentCharacter.id) && total > playable) {
        if (!note) {
          note = el('p', 'tkp-story-note');
          note.style.cssText = 'margin:0 0 12px;font-size:12px;line-height:1.6;opacity:.78;width:100%';
          host.prepend(note);
        }
        note.textContent = `已内置 ${playable} / 共 ${total} 篇剧情。其余 ${total - playable} 篇是关服前需账号持有角色才能获取的专属剧本，官方接口已关闭且公开玩家存档未收录，无法自动拉取；若你本地有当年抓取的 scene_*.bin，仍可导入补全。`;
      } else if (note) {
        note.remove();
      }
    }
    const rows = Array.from(document.querySelectorAll<HTMLElement>('#role-stories .role-story-row'));
    rows.forEach((row, i) => {
      const meta = list[i];
      if (!meta) return;
      const btn = row.querySelector<HTMLButtonElement>('.role-story-button');
      if (!btn) return;
      btn.dataset.storyId = meta.id;
      if (meta.downloaded === false) {
        btn.disabled = false;
        btn.classList.add('tkp-story-locked');
        btn.textContent = String(btn.textContent || meta.title || '').replace(/ · 未下载$/, ' · 未内置');
        btn.title = `该篇为关服前账号限定剧情（scene bin：${(meta.binIds || []).join(', ') || meta.id}），公开存档未收录。如本地有当年抓取的剧本文件可点击导入。`;
      } else {
        btn.classList.remove('tkp-story-locked');
      }
      const tagsBox = row.querySelector<HTMLElement>('.story-tags');
      if (tagsBox && !(tagsBox as any).dataset.tkpDone) {
        (tagsBox as any).dataset.tkpDone = '1';
        if (!tagsBox.textContent?.includes('首章')) {
          const extra = el('span', 'tkp-extra-tag', `${(meta.binIds || []).length || 1} 场景`);
          tagsBox.append(extra);
        }
      }
    });
  }

  fillCgDom(btn: HTMLElement, cg: any) {
    const img = btn.querySelector('img');
    if (!img) return;
    btn.classList.toggle('tkp-cg-ready', Boolean(cg.file));
    btn.classList.toggle('tkp-cg-loading', !cg.file && Boolean(btn.dataset.cgLoading));
    if (cg.file) {
      if (img.getAttribute('src') !== this.api.asset(cg.file)) img.src = this.api.asset(cg.file);
      img.style.display = '';
      img.hidden = false;
      btn.classList.remove('tkp-cg-loading');
      delete btn.dataset.cgLoading;
    } else {
      img.removeAttribute('src');
      img.style.display = 'none';
      if (!btn.querySelector('.tkp-cg-ph')) {
        const ph = el('span', 'tkp-cg-ph', '点击加载 / 自动预览');
        btn.prepend(ph);
      }
    }
    if (cg.file) btn.querySelector('.tkp-cg-ph')?.remove();
  }

  async resolveCgItem(cg: any): Promise<void> {
    if (cg.file || !cg.rel) return;
    const res = await resolveImageBundle(this.assetRoot, cg.rel);
    cg.file = res.file;
    cg.downloaded = true;
    const indexFileUrl = this.api.asset('index.json');
    void indexFileUrl;
  }

  onCgClickCapture = (event: Event) => {
    const target = event.target as HTMLElement | null;
    const btn = target?.closest('.role-image') as HTMLElement | null;
    if (!btn) return;
    const cg = this.currentCgList[Number(btn.dataset.cgIndex)];
    if (!cg || cg.file) return; // ready -> let host handle click
    event.preventDefault();
    event.stopImmediatePropagation();
    if (btn.dataset.cgLoading) return;
    btn.dataset.cgLoading = '1';
    btn.classList.add('tkp-cg-loading');
    const ph = btn.querySelector('.tkp-cg-ph');
    if (ph) ph.textContent = '正在从 CDN 拉取 CG…';
    this.resolveCgItem(cg)
      .then(() => {
        this.fillCgDom(btn, cg);
        btn.click();
      })
      .catch((err: unknown) => {
        delete btn.dataset.cgLoading;
        btn.classList.remove('tkp-cg-loading');
        if (ph) ph.textContent = '拉取失败，点击重试';
        this.notify(`CG 拉取失败：${(err as Error)?.message || String(err)}`);
      });
  };

  onVoiceClickCapture = (event: Event) => {
    const target = event.target as HTMLElement | null;
    const btn = target?.closest('.voice-choice') as HTMLButtonElement | null;
    if (!btn) return;
    const tag = btn.dataset.tkpTag || '';
    const item = this.currentVoiceList.find(v => v.tag === tag);
    if (!item || item.file) return; // ready -> host native handler plays item.file
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.pendingVoices.has(tag)) return;
    this.pendingVoices.add(tag);
    const labelEl = btn.querySelector('.voice-label');
    const origLabel = labelEl?.textContent || item.label || tag;
    btn.classList.add('tkp-voice-loading');
    if (labelEl) labelEl.textContent = `${origLabel}（语音包导出中…）`;
    const qs = new URLSearchParams({ k: 'cvoice', u: tag, s: this.currentCharacter?.id || '', all: '1' }).toString();
    fetch(`${this.mediaApi}?${qs}`)
      .then(async res => {
        const body = await res.json();
        if (!res.ok || !body.clips) throw new Error(body.error || `HTTP ${res.status}`);
        const clips: Record<string, string> = body.clips;
        let matched = 0;
        for (const v of this.currentVoiceList) {
          if (clips[v.tag]) {
            v.file = clips[v.tag];
            v.downloaded = true;
            matched++;
          }
        }
        // Update DOM buttons for all hydrated tags
        for (const b of document.querySelectorAll<HTMLButtonElement>('#role-voices .voice-choice')) {
          const t = b.dataset.tkpTag || '';
          const vi = this.currentVoiceList.find(v => v.tag === t);
          if (vi?.file) {
            b.dataset.voiceFile = vi.file;
            b.classList.remove('tkp-voice-pending');
          }
        }
        if (!item.file) throw new Error(`该语音包中未找到语音 ${tag}（已导出 ${matched} 条其他语音）`);
        btn.click();
      })
      .catch((err: unknown) => {
        this.notify(`语音加载失败：${(err as Error)?.message || String(err)}`);
      })
      .finally(() => {
        this.pendingVoices.delete(tag);
        btn.classList.remove('tkp-voice-loading');
        if (labelEl && labelEl.textContent?.includes('语音包导出中')) labelEl.textContent = origLabel;
      });
  };

  onStoryClickCapture = (event: Event) => {
    const target = event.target as HTMLElement | null;
    const btn = target?.closest('.role-story-button') as HTMLButtonElement | null;
    if (!btn || !btn.classList.contains('tkp-story-locked')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const storyId = btn.dataset.storyId || '';
    const meta = (this.currentLibrary?.stories || []).find((s: any) => s.id === storyId);
    this.openImportModal(meta || null);
  };

  async triggerCollect(id: string, scope: string) {
    try {
      const res = await fetch(`${this.mediaApi.replace(/media-resolve$/, 'collect')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, scope }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      this.notify(`已开始后台预下载（范围：${scope}），进度见页面顶部任务栏。`);
    } catch (err) {
      this.notify(`启动下载失败：${(err as Error)?.message || String(err)}`);
    }
  }

  // ---------------- Portrait expressions & skins ----------------

  ensureExprBar() {
    if (document.getElementById('tkp-expr-bar')) return;
    const anchor = document.getElementById('portrait-forms');
    if (!anchor) return;
    const wrap = el('div', 'tkp-expr-bar');
    wrap.id = 'tkp-expr-bar';
    const exprBox = el('div', 'tkp-expr-list');
    exprBox.id = 'tkp-expr-list';
    const skinSelect = el('select', 'tkp-skin-select');
    skinSelect.id = 'tkp-skin-select';
    skinSelect.hidden = true;
    skinSelect.setAttribute('aria-label', '立绘皮肤');
    skinSelect.addEventListener('change', () => {
      const p = findPlayerByContainer('role-portrait-motion');
      if (p) p.setSkin(skinSelect.value);
    });
    wrap.append(exprBox, skinSelect);
    anchor.insertAdjacentElement('afterend', wrap);
  }

  renderExprBar() {
    this.ensureExprBar();
    const box = document.getElementById('tkp-expr-list');
    const skinSelect = document.getElementById('tkp-skin-select') as HTMLSelectElement | null;
    const p = findPlayerByContainer('role-portrait-motion');
    if (!box || !p?.spine) {
      if (box) box.replaceChildren(el('span', 'tkp-expr-hint', '立绘加载完成后可在此切换表情差分与皮肤（也可直接滚动查看）'));
      return;
    }
    const anims: string[] = (p.spine.skeleton?.data?.animations || []).map((a: any) => a.name);
    box.replaceChildren();
    for (const a of anims.slice(0, 24)) {
      const b = el('button', 'tkp-expr-btn', expressionLabel(a));
      b.type = 'button';
      b.dataset.anim = a;
      b.title = a;
      b.setAttribute('aria-pressed', String(p.animation === a));
      b.addEventListener('click', () => {
        findPlayerByContainer('role-portrait-motion')?.setAnimation(a, true);
        this.highlightActiveExpr();
      });
      box.append(b);
    }
    if (skinSelect) {
      const skins: string[] = p.getSkins();
      skinSelect.replaceChildren();
      for (const s of skins) {
        const opt = el('option', '', s);
        opt.value = s;
        skinSelect.append(opt);
      }
      if (skins.length > 1) {
        skinSelect.hidden = false;
        const cur = p.spine.skeleton.skin?.name;
        if (cur && skins.includes(cur)) skinSelect.value = cur;
      } else {
        skinSelect.hidden = true;
      }
    }
  }

  highlightActiveExpr() {
    const p = findPlayerByContainer('role-portrait-motion');
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tkp-expr-list .tkp-expr-btn')) {
      b.setAttribute('aria-pressed', String(b.dataset.anim === p?.animation));
    }
  }

  // ---------------- Icons ----------------

  async loadIconInto(img: HTMLImageElement, rel: string) {
    try {
      const url = await this.fetchIconUrl(rel);
      if (img.dataset.iconRel === rel && url) {
        img.src = url;
        img.hidden = false;
        img.style.display = '';
      }
    } catch {
      /* placeholder glyph remains */
    }
  }

  fetchIconUrl(rel: string): Promise<string> {
    const cached = this.iconUrls.get(rel);
    if (cached) return Promise.resolve(cached);
    if (this.iconPending.has(rel)) {
      return this.iconPending.get(rel)!.then(() => this.iconUrls.get(rel) || '');
    }
    const p = resolveImageBundle(this.assetRoot, rel)
      .then(res => {
        const url = this.api.asset(res.file);
        this.iconUrls.set(rel, url);
        return url;
      })
      .finally(() => {
        this.iconPending.delete(rel);
      });
    this.iconPending.set(rel, p);
    return p.then(url => {
      // Hydrate any other currently visible imgs with same iconRel
      for (const elm of document.querySelectorAll<HTMLImageElement>(`img[data-icon-rel="${CSS.escape(rel)}"]`)) {
        elm.src = url;
        elm.hidden = false;
      }
      return url;
    });
  }

  // ---------------- Import modal ----------------

  notify(text: string) {
    let toast = document.getElementById('tkp-toast');
    if (!toast) {
      toast = el('div', 'tkp-toast');
      toast.id = 'tkp-toast';
      document.body.append(toast);
    }
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout((this as any).toastTimer);
    (this as any).toastTimer = setTimeout(() => { toast!.hidden = true; }, 6500);
  }

  async refreshLibraryInPlace(library: any) {
    const url = this.api.asset('index.json');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return;
    const fresh = await res.json();
    const byId = new Map<string, any>((fresh.stories || []).map((s: any) => [s.id, s]));
    for (const s of library.stories || []) {
      const f = byId.get(s.id);
      if (!f) continue;
      s.downloaded = f.downloaded;
      s.file = f.file;
      s.tags = f.tags;
      s.complete = f.complete;
    }
    this.api.rerender?.();
  }

  openImportModal(storyMeta: any = null) {
    if (!this.modal) {
      this.modal = el('div', 'tkp-modal-backdrop');
      this.modal.hidden = true;
      const dialog = el('div', 'tkp-modal');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      const head = el('div', 'tkp-modal-head');
      head.append(el('strong', '', '导入 Tenkei Paradox 已抓剧本'));
      const closeBtn = el('button', 'secondary-button', '关闭');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => this.closeImportModal());
      head.append(closeBtn);
      this.modalBody = el('div', 'tkp-modal-body');
      dialog.append(head, this.modalBody);
      this.modal.append(dialog);
      this.modal.addEventListener('click', event => {
        if (event.target === this.modal) this.closeImportModal();
      });
      document.body.append(this.modal);
    }
    this.modal.hidden = false;
    this.renderImportModalContent(storyMeta);
    this.loadImportStatus();
  }

  closeImportModal() {
    if (this.modal) this.modal.hidden = true;
  }

  renderImportModalContent(storyMeta: any) {
    if (!this.modalBody) return;
    const body = this.modalBody;
    body.replaceChildren();

    if (storyMeta) {
      const info = el('div', 'tkp-import-target');
      info.append(
        el('strong', '', `目标剧情：${storyMeta.title}（未内置）`),
        el('p', '', `这不是没提供自动获取：该篇剧本在关服前就必须用持有对应角色的游戏账号向服务器申请签名下载，不属于离线版内嵌内容，也不在两份公开玩家分享存档内。官方 API 现已关闭（返回空响应），因此服务器无法再签发下载链接。需要场景 bin 编号：${(storyMeta.binIds || []).join('、') || storyMeta.id}。如果你手头或网上其它私有存档里有对应的 scene_<编号>.bin，导入下面三种方式之一即可观看：`),
      );
      body.append(info);
    }

    body.append(el('p', 'tkp-import-p', '当前版本已直接内置 2,963 篇剧情文本（主线 1,091/1,091 全部内置、活动 944/982、角色剧情 891 篇等），开箱即看无需导入。仅剩公开存档未覆盖的约 1,254 篇账号限定剧本无法自动获取；支持以下本地剧本导入：'));
    const ul = el('ul', 'tkp-import-list');
    for (const line of [
      'scene_<编号>.bin / scene_<编号>.json（collector 导出目录 story/<episodeId>/ 下的文件）',
      'getDetails.bin（内嵌 production/scenes/<编号>.bin 签名链接，若签名未过期会自动从 CDN 下载）',
      '服务器本地目录路径（例如 collector 的整个导出根目录，会递归扫描其中所有 scene_*.bin）',
    ]) ul.append(el('li', '', line));
    body.append(ul);

    // 1. Browser file picker + drag drop
    const sec1 = el('div', 'tkp-import-sec');
    sec1.append(el('h4', '', '方式一：直接从本机选择 / 拖入文件（推荐）'));
    const drop = el('div', 'tkp-dropzone', '点击选择或把 scene_*.bin / getDetails.bin 拖到这里（可多选）');
    const input = el('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.bin,.json,.msgpack';
    input.style.display = 'none';
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('dragover', e => {
      e.preventDefault();
      drop.classList.add('is-over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', e => {
      e.preventDefault();
      drop.classList.remove('is-over');
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length) this.uploadFiles(files);
    });
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      if (files.length) this.uploadFiles(files);
    });
    sec1.append(drop, input);
    body.append(sec1);

    // 2. Server-local directory scan (default drop dir or custom path)
    const sec2 = el('div', 'tkp-import-sec');
    sec2.append(el('h4', '', '方式二：放到服务器投放目录，或填写服务器上的目录路径'));
    const dirLine = el('p', 'tkp-import-dir', this.importDefaultDir ? `默认投放目录：${this.importDefaultDir}` : '正在读取默认投放目录…');
    const scanRow = el('div', 'tkp-import-row');
    const scanDefaultBtn = el('button', 'secondary-button tkp-btn-accent', '扫描默认投放目录并导入');
    scanDefaultBtn.type = 'button';
    scanDefaultBtn.addEventListener('click', () => this.postImport({ dir: true }, storyMeta));
    scanRow.append(scanDefaultBtn);
    const customRow = el('div', 'tkp-import-row');
    const pathInput = el('input', 'tkp-path-input') as HTMLInputElement;
    pathInput.type = 'text';
    pathInput.placeholder = '服务器上的目录或文件路径（如 F:\\export\\story 或 ...\\scene_400101.bin）';
    const scanCustomBtn = el('button', 'secondary-button', '扫描该路径');
    scanCustomBtn.type = 'button';
    scanCustomBtn.addEventListener('click', () => {
      const p = pathInput.value.trim();
      if (!p) { this.notify('请先填写服务器上的路径。'); return; }
      this.postImport({ path: p, dir: false }, storyMeta);
    });
    customRow.append(pathInput, scanCustomBtn);
    sec2.append(dirLine, scanRow, customRow);
    body.append(sec2);

    const statusBox = el('div', 'tkp-import-status');
    statusBox.id = 'tkp-import-status';
    statusBox.textContent = '导入过程中请保持页面打开；完成后剧情列表会自动刷新为可播放状态。';
    body.append(statusBox);
  }

  async loadImportStatus() {
    try {
      const res = await fetch(`${this.mediaApi.replace(/media-resolve$/, 'import-scenes')}`);
      const st = await res.json();
      this.importDefaultDir = st.dir || '';
      const dirEl = document.querySelector('.tkp-import-dir');
      if (dirEl && this.importDefaultDir) dirEl.textContent = `默认投放目录：${this.importDefaultDir}（当前已导入 ${st.importedFiles || 0} 段场景剧本）`;
    } catch {
      /* ignore */
    }
  }

  async uploadFiles(files: File[]) {
    if (this.importBusy) { this.notify('已有导入任务正在进行中。'); return; }
    this.importBusy = true;
    const statusBox = document.getElementById('tkp-import-status');
    try {
      // Split into batches of <= ~24 MB base64 to keep each POST well below limits.
      let batch: Array<{ name: string; data: string }> = [];
      let batchBytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        if (statusBox) statusBox.textContent = `正在上传并导入 ${batch.length} 个文件（累计批次解析中）…`;
        const res = await fetch(`${this.mediaApi.replace(/media-resolve$/, 'import-scenes')}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ files: batch }),
        });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        batch = [];
        batchBytes = 0;
        return body;
      };
      let lastRes: any = null;
      for (const file of files) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(',')[1] || '');
          r.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
          r.readAsDataURL(file);
        });
        batch.push({ name: file.name, data: dataUrl });
        batchBytes += dataUrl.length;
        if (batchBytes > 24 * 1024 * 1024) {
          const r = await flush();
          if (r) lastRes = r;
        }
      }
      const tail = await flush();
      if (tail) lastRes = tail;
      await this.finishImport(lastRes, null, statusBox);
    } catch (err) {
      if (statusBox) statusBox.textContent = `导入失败：${(err as Error)?.message || String(err)}`;
    } finally {
      this.importBusy = false;
    }
  }

  async postImport(payload: Record<string, unknown>, storyMeta: any) {
    if (this.importBusy) { this.notify('已有导入任务正在进行中。'); return; }
    this.importBusy = true;
    const statusBox = document.getElementById('tkp-import-status');
    if (statusBox) statusBox.textContent = '正在扫描并导入，请稍候…';
    try {
      const res = await fetch(`${this.mediaApi.replace(/media-resolve$/, 'import-scenes')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      await this.finishImport(body, storyMeta, statusBox);
    } catch (err) {
      if (statusBox) statusBox.textContent = `导入失败：${(err as Error)?.message || String(err)}`;
    } finally {
      this.importBusy = false;
    }
  }

  async finishImport(body: any, storyMeta: any, statusBox: HTMLElement | null) {
    const summary = `扫描 ${body.scannedFiles || 0} 个文件，本次导入 ${body.imported || 0} 段场景，累计已导入 ${body.totalImported || 0} 段，当前内置+导入可播剧情共 ${body.playableStories || 0} 篇。`;
    const errs = (body.errors || []).length ? `\n部分提示：${(body.errors || []).slice(0, 3).join('；')}` : '';
    if (statusBox) statusBox.textContent = summary + errs;
    if (this.currentLibrary) {
      await this.refreshLibraryInPlace(this.currentLibrary);
      if (storyMeta) {
        const updated = (this.currentLibrary.stories || []).find((s: any) => s.id === storyMeta.id);
        if (updated?.downloaded) {
          this.closeImportModal();
          setTimeout(() => {
            const btn = document.querySelector<HTMLButtonElement>(`#role-stories .role-story-button[data-story-id="${CSS.escape(storyMeta.id)}"]`);
            btn?.click();
          }, 200);
        }
      }
    } else {
      this.notify('剧本导入完成，列表已刷新。');
    }
  }
}
