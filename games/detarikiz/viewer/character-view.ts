import { makeMediaResolver } from './story-player.ts';
import { DtkSessionPanel } from './session-panel.ts';
import { activeModelPlayers, loadCharMetaSafe, type CostumeListItem } from './model-viewer.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function avatarGradient(id: string): string {
  let h = 0;
  for (let i = 0; i < String(id).length; i++) h = (h * 31 + String(id).charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `linear-gradient(155deg, hsl(${hue} 42% 34%) 0%, hsl(${(hue + 40) % 360} 48% 18%) 100%)`;
}

interface VoiceItem { tag: string; label: string; group?: string; voiceKey: string; file?: string }
interface PortraitItem { phase: string; label?: string; file?: string; model?: string; portraitKey?: string }

export class DetarikiCatalogView {
  api: any;
  asset: (file: string) => string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  iconObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  token = 0;
  destroyed = false;
  events = new AbortController();
  voiceMap = new WeakMap<HTMLElement, VoiceItem>();
  voiceAudio = new Audio();
  boundVoices = new WeakSet<HTMLElement>();
  controlPanel: HTMLDivElement | null = null;
  currentSyncCard: (() => void) | null = null;
  sessionPanel: DtkSessionPanel;

  constructor(api: any) {
    this.api = api;
    this.asset = api.asset || ((file: string) => `library/${file}`);
    this.resolveMedia = makeMediaResolver(this.asset(''));
    this.sessionPanel = new DtkSessionPanel(this.asset(''));
    queueMicrotask(() => {
      const forms = document.getElementById('portrait-forms');
      if (!forms) return;
      forms.addEventListener('click', () => queueMicrotask(() => this.currentSyncCard?.()), { signal: this.events.signal });
      new MutationObserver(() => this.currentSyncCard?.()).observe(forms, { attributes: true, childList: true, attributeFilter: ['data-phase'] });
    });
    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const img = entry.target as HTMLImageElement;
        const key = img.dataset.iconKey;
        if (!key) continue;
        this.resolveMedia('portrait', key).then(res => {
          if (!this.destroyed && img.isConnected) img.src = this.asset(res.file);
        }).catch(() => {});
      }
    }, { rootMargin: '300px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.iconObserver?.disconnect();
    host.classList.add('dtk-catalog-grid');
    host.replaceChildren();
    for (const character of items) {
      const card = el('div', 'character-card dtk-card');
      const open = el('button', 'character-open dtk-card-open');
      open.type = 'button';
      open.dataset.characterId = character.id;
      open.setAttribute('aria-label', `鉴赏 ${character.name}`);

      const thumb = el('span', 'character-thumbnail dtk-card-thumb dtk-avatar-thumb');
      thumb.style.background = avatarGradient(character.id);
      const initials = el('span', 'dtk-avatar-glyph', character.id === 'main' ? 'ZX' : String(character.name || character.id).slice(0, 2));
      const badge = el('span', 'dtk-avatar-badge', character.id === 'main' ? 'STORY' : `No.${character.id}`);
      thumb.append(initials, badge);

      const caption = el('span', 'character-caption dtk-card-caption');
      const sub = character.id === 'main'
        ? '全角色与剧情总览'
        : [character.cv ? `CV: ${character.cv}` : `No.${character.id}`, character.storyCount ? `${character.storyCount} 篇剧情` : ''].filter(Boolean).join(' · ');
      caption.append(el('strong', '', character.name), el('small', character.collected ? 'available' : '', sub));
      open.append(thumb, caption);
      open.addEventListener('click', () => { if (!this.destroyed) this.api.openRole?.(character); }, { signal: this.events.signal });
      card.append(open);
      if ((favorites instanceof Set && favorites.has(character.id)) || tab === 'favorites') card.classList.add('is-favorite');
      host.append(card);
    }
  }

  setBusy(_busy: boolean) {}

  renderRole(character: any, _library: any) {
    if (this.destroyed) return;
    this.activeCharacter = character;
    this.voiceAudio.pause();
    this.token++;
    const t = this.token;
    queueMicrotask(() => {
      if (!this.destroyed && t === this.token && this.activeCharacter === character) {
        this.enhanceRole(character);
      }
    });
  }

  private enhanceRole(character: any) {
    const t = this.token;
    const desc = $('role-description');
    if (desc) {
      desc.textContent = character.id === 'main'
        ? '全部角色与内置全量剧情总览（点击「剧情」页签浏览 3D 剧情，共收录约 4,900 篇含未解锁剧本）。'
        : [character.cv ? `CV：${character.cv}` : '', character.rarityLabel || '', '3D 模型立绘、换装、表情差分与语音可在线即时拉取'].filter(Boolean).join(' · ');
    }

    const icon = $('role-icon') as HTMLImageElement | null;
    if (icon) icon.hidden = true;

    // Static card portrait (phase === 'card')
    const syncCard = () => {
      if (this.destroyed || this.activeCharacter !== character || this.token !== t) return;
      const forms = $('portrait-forms');
      const phase = forms?.dataset.phase || '';
      const slots: PortraitItem[] = character.portraits || [];
      const slot = slots.find(p => p.phase === phase) || slots[0];
      const art = $('role-art') as HTMLImageElement | null;
      if (!art || !slot || slot.phase !== 'card') {
        if (art && (!slot || slot.phase !== 'card')) { /* keep model3d clean */ }
        return;
      }
      const cardKey = slot.portraitKey || '';
      if (cardKey) {
        this.resolveMedia('portrait', String(cardKey)).then(res => {
          if (this.destroyed || this.token !== t || slot.phase !== ($('portrait-forms')?.dataset.phase || '')) return;
          art.src = this.asset(res.file);
          art.hidden = false;
          if (icon) icon.hidden = true;
        }).catch(() => {});
      }
    };
    this.currentSyncCard = syncCard;
    syncCard();

    this.buildPortraitControls(character, t);
    this.enhanceVoices(character);
  }

  private buildPortraitControls(character: any, token: number) {
    const forms = $('portrait-forms');
    if (!forms || character.id === 'main') return;
    this.controlPanel?.remove();
    const panel = el('div', 'dtk-portrait-controls');
    panel.hidden = false;
    forms.after(panel);
    this.controlPanel = panel;

    const apiBase = String(this.asset('')).replace(/library\/?$/, 'api/');
    const cid = Number(character.id) || 0;
    const charMetaP = loadCharMetaSafe(apiBase, cid);

    const mkLabel = (text: string, ctrl: HTMLElement) => {
      const wrap = el('label', 'dtk-ctrl-item');
      wrap.append(el('span', '', text), ctrl);
      return wrap;
    };

    const cosSel = el('select', 'dtk-cos-select') as HTMLSelectElement;
    cosSel.setAttribute('aria-label', '3D 服装');
    const curCos = character.defaultCostumeKey || '10000_1';
    const toCosPair = (raw: string | CostumeListItem): { value: string; label: string } => typeof raw === 'string'
      ? { value: raw, label: raw }
      : { value: String(raw.key || ''), label: `${raw.label || raw.key} (${raw.key})` };
    const initOpt = el('option', '', `默认服装 ${curCos}`) as HTMLOptionElement;
    initOpt.value = curCos;
    cosSel.append(initOpt);

    const motionSel = el('select', 'dtk-motion-select') as HTMLSelectElement;
    motionSel.setAttribute('aria-label', '3D 动作');
    const skelAnims: string[] = [];
    charMetaP.then(m => {
      const ms = m.character?.motions || [];
      for (const mv of ms) if (!skelAnims.includes(mv)) skelAnims.push(mv);
      fillMotionSelect();
    });

    const facialSel = el('select', 'dtk-facial-select') as HTMLSelectElement;
    facialSel.setAttribute('aria-label', '表情差分');
    const nf = el('option', '', 'normal（默认）') as HTMLOptionElement;
    nf.value = 'normal';
    facialSel.append(nf);

    const bustBtn = el('button', 'secondary-button dtk-framing-bust', '半身') as HTMLButtonElement;
    bustBtn.type = 'button';
    const fullBtn = el('button', 'secondary-button dtk-framing-full', '全身') as HTMLButtonElement;
    fullBtn.type = 'button';

    const currentPlayer = () => [...activeModelPlayers].find(p => p.container.id === 'role-portrait-motion') || [...activeModelPlayers][0];

    cosSel.addEventListener('change', () => {
      const p = currentPlayer() as any;
      if (p?.loadCostume) p.loadCostume(cosSel.value);
    }, { signal: this.events.signal });
    motionSel.addEventListener('change', () => {
      const p = currentPlayer() as any;
      if (p?.setAnimation) p.setAnimation(motionSel.value);
    }, { signal: this.events.signal });
    facialSel.addEventListener('change', () => {
      const p = currentPlayer() as any;
      if (p?.applyFacial) p.applyFacial(facialSel.value);
    }, { signal: this.events.signal });
    bustBtn.addEventListener('click', () => { const p = currentPlayer() as any; if (p?.setFraming) p.setFraming('bust'); }, { signal: this.events.signal });
    fullBtn.addEventListener('click', () => { const p = currentPlayer() as any; if (p?.setFraming) p.setFraming('full'); }, { signal: this.events.signal });

    panel.append(mkLabel('3D 服装', cosSel), mkLabel('动作', motionSel), mkLabel('表情', facialSel), bustBtn, fullBtn);

    charMetaP.then(m => {
      if (this.destroyed || token !== this.token) return;
      const rawList: Array<string | CostumeListItem> = m.character?.costumeList || [];
      const pairs = rawList.map(toCosPair).filter(p => p.value);
      cosSel.replaceChildren();
      if (!pairs.some(p => p.value === curCos)) pairs.unshift({ value: curCos, label: `${curCos}（默认）` });
      for (const p of pairs) {
        const o = el('option', '', p.value === curCos ? `${p.label}（默认）` : p.label) as HTMLOptionElement;
        o.value = p.value;
        cosSel.append(o);
      }
      cosSel.value = curCos;

      const fKeys = Object.keys(m.facials || {});
      facialSel.replaceChildren(facialSel.options[0]);
      for (const fk of fKeys) {
        if (fk === 'normal') continue;
        const o = el('option', '', fk) as HTMLOptionElement;
        o.value = fk;
        facialSel.append(o);
      }
    });

    const fillMotionSelect = () => {
      motionSel.replaceChildren();
      const base: string[] = [...skelAnims];
      const defaults = ['m_standup_idle_1', 'sg_standup_think1', 'sg_standup_trouble2', 'sg_standup_glad4', 'standup_idle8', 'c_idle_12'];
      for (const d of defaults) if (!base.includes(d)) base.unshift(d);
      for (const mv of base.slice(0, 60)) {
        const o = el('option', '', mv) as HTMLOptionElement;
        o.value = mv;
        motionSel.append(o);
      }
    };
    fillMotionSelect();
  }

  private enhanceVoices(character: any) {
    const container = $('role-voices');
    if (!container) return;
    const voices: VoiceItem[] = character.voices || [];
    const groupOrder: string[] = [];
    for (const v of voices) {
      const g = v.group || '角色语音';
      if (!groupOrder.includes(g)) groupOrder.push(g);
    }
    const sections = Array.from(container.querySelectorAll<HTMLElement>('.voice-category'));
    sections.forEach((sec, gIdx) => {
      const h3Text = sec.querySelector('h3')?.textContent || '';
      const gName = groupOrder.includes(h3Text) ? h3Text : groupOrder[gIdx];
      if (!gName) return;
      const items = voices.filter(v => (v.group || '角色语音') === gName);
      Array.from(sec.querySelectorAll<HTMLElement>('.voice-choice')).forEach((btn, i) => {
        const item = items[i];
        if (!item) return;
        this.voiceMap.set(btn, item);
        btn.dataset.voiceTag = item.tag;
      });
    });

    if (!this.boundVoices.has(container)) {
      this.boundVoices.add(container);
      container.addEventListener('click', e => {
        if (this.destroyed) return;
        const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLButtonElement | null;
        if (!btn) return;
        const item = this.voiceMap.get(btn);
        if (!item) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.voiceAudio.pause();
        const localFile = typeof item.file === 'string' && item.file && item.file !== 'undefined' ? item.file : '';
        const resolved = localFile ? Promise.resolve({ file: localFile }) : this.resolveMedia('voice', item.voiceKey);
        resolved.then(res => {
          if (this.destroyed) return;
          const audioUrl = res.file.startsWith('http') || res.file.startsWith('/') ? res.file : this.asset(res.file);
          this.voiceAudio.src = audioUrl;
          this.voiceAudio.currentTime = 0;
          this.voiceAudio.play().catch(() => {});
          const title = $('role-voice-title');
          if (title) { title.textContent = item.label || item.tag; title.hidden = false; }
          this.voiceAudio.dataset.tag = item.tag;
          for (const b of container.querySelectorAll<HTMLElement>('.voice-choice')) b.setAttribute('aria-pressed', String(b === btn));
        }).catch(() => {});
      }, true);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.iconObserver?.disconnect();
    this.voiceAudio.pause();
    this.voiceAudio.src = '';
    this.controlPanel?.remove();
    this.controlPanel = null;
    this.sessionPanel.destroy();
  }
}
