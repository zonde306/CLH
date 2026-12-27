import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { figurePortraitSpec } from '../src/parse.ts';
import type { AnyMap } from '../src/source.ts';
import { resolveMediaUrl } from './player.ts';

type ResolveFn = (kind: string, u: string) => Promise<string>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function cdnFallback(u: string): string {
  const encoded = u.split('/').map(encodeURIComponent).join('/');
  return `https://tcd3-master-front.tencross.site/res/${encoded}`;
}

class AudioBank {
  voice = new Audio();
  bgm = new Audio();
  loopSe = new Audio();
  currentBgm = '';
  currentLoopSe = '';
  ones: HTMLAudioElement[] = [];
  private generation = 0;

  constructor() {
    this.bgm.loop = true;
    this.bgm.volume = 0.32;
    this.loopSe.loop = true;
    this.loopSe.volume = 0.5;
    this.voice.preload = 'auto';
  }

  playVoice(path: string, resolve: ResolveFn): Promise<void> {
    const gen = ++this.generation;
    this.voice.pause();
    this.voice.removeAttribute('src');
    if (!path) return Promise.resolve();
    return resolve('audio', path).then(url => {
      if (gen !== this.generation) return;
      this.voice.src = url;
      return this.voice.play().catch(() => {});
    }).catch(() => {});
  }

  syncBgm(path: string, resolve: ResolveFn): void {
    if (path === this.currentBgm) return;
    this.currentBgm = path;
    if (!path) { this.bgm.pause(); this.bgm.removeAttribute('src'); return; }
    resolve('audio', path).then(url => {
      if (path !== this.currentBgm) return;
      this.bgm.src = url;
      this.bgm.play().catch(() => {});
    }).catch(() => {});
  }

  syncLoopSe(path: string, resolve: ResolveFn): void {
    if (path === this.currentLoopSe) return;
    this.currentLoopSe = path;
    if (!path) { this.loopSe.pause(); this.loopSe.removeAttribute('src'); return; }
    resolve('audio', path).then(url => {
      if (path !== this.currentLoopSe) return;
      this.loopSe.src = url;
      this.loopSe.play().catch(() => {});
    }).catch(() => {});
  }

  playSeList(list: string[], resolve: ResolveFn): void {
    for (const path of list || []) {
      const a = new Audio();
      this.ones.push(a);
      if (this.ones.length > 32) this.ones.shift()?.pause();
      resolve('audio', path).then(url => { a.src = url; return a.play().catch(() => {}); }).catch(() => {});
    }
  }

  stopAll(): void {
    this.generation++;
    this.currentBgm = '';
    this.currentLoopSe = '';
    for (const a of [this.voice, this.bgm, this.loopSe, ...this.ones]) {
      try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ }
    }
    this.ones = [];
  }
}

class StageView {
  root = el('div', 'kp-stage');
  bg = el('img', 'kp-bg');
  video = el('video', 'kp-video');
  figLayer = el('div', 'kp-figures');
  flashEl = el('div', 'kp-flash');
  private figs = new Map<string, HTMLImageElement>();
  private curBg = '';
  private curVideo = '';

  constructor() {
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.preload = 'auto';
    this.bg.alt = '';
    this.root.append(this.bg, this.video, this.figLayer, this.flashEl);
  }

  async render(row: AnyMap, resolve: ResolveFn, standStage: AnyMap, token: number): Promise<void> {
    this.syncBackdrop(row, resolve, token);
    this.syncFigures(row.ch || [], resolve, standStage, token);
    if (row.flash) {
      this.flashEl.style.background = row.flash;
      this.flashEl.classList.remove('kp-flash-active');
      void this.flashEl.offsetWidth;
      this.flashEl.classList.add('kp-flash-active');
    }
  }

  private syncBackdrop(row: AnyMap, resolve: ResolveFn, token: number): void {
    const videoPath = row.video || '';
    const bgPath = row.bg || '';
    if (videoPath) {
      this.root.classList.add('has-video');
      if (videoPath !== this.curVideo) {
        this.curVideo = videoPath;
        this.video.loop = /_loop\.mp4$/i.test(videoPath);
        resolve('video', videoPath).then(url => {
          if (token !== this.curToken) return;
          this.video.src = url;
          this.video.play().catch(() => {});
        }).catch(() => {
          if (token !== this.curToken) return;
          this.video.src = cdnFallback(videoPath);
          this.video.play().catch(() => {});
        });
      }
      return;
    }
    if (this.curVideo) {
      this.curVideo = '';
      this.root.classList.remove('has-video');
      try { this.video.pause(); this.video.removeAttribute('src'); this.video.load(); } catch { /* ignore */ }
    }
    if (bgPath !== this.curBg) {
      this.curBg = bgPath;
      if (!bgPath) { this.bg.removeAttribute('src'); return; }
      resolve('image', bgPath).then(url => {
        if (this.bg.dataset.bgPath === bgPath) this.bg.src = url;
      }).catch(() => {
        if (this.bg.dataset.bgPath === bgPath) this.bg.src = cdnFallback(bgPath);
      });
    }
    this.bg.dataset.bgPath = bgPath;
  }

  private curToken = 0;

  private syncFigures(ch: AnyMap[], resolve: ResolveFn, standStage: AnyMap, token: number): void {
    this.curToken = token;
    const active = new Set<string>();
    ch.forEach((f, idx) => {
      if (!f || !f.k) return;
      active.add(String(f.k));
      let img = this.figs.get(f.k);
      if (!img) {
        img = el('img', 'kp-figure');
        img.alt = '';
        this.figs.set(f.k, img);
        this.figLayer.append(img);
      }
      img.style.zIndex = String(idx + 1);
      const spec = figurePortraitSpec({
        k: String(f.k), b: String(f.b || 'body00'), br: String(f.br || ''), e: String(f.e || ''), l: String(f.l || ''), h: Number(f.h || 0), rb: Number(f.rb || 0),
      });
      const st = standStage?.[f.k];
      if (st) this.placeFigure(img, st, f, token);
      else {
        img.style.left = `${Number(f.p ?? 0.5) * 100}%`;
        img.style.bottom = '0';
        img.style.height = `${Math.min(96, 80 * Number(f.s || 1))}%`;
        img.style.width = 'auto';
        img.style.transform = 'translateX(-50%)';
      }
      if (img.dataset.spec !== spec) {
        img.dataset.spec = spec;
        resolve('portrait', spec).then(url => {
          if (img?.dataset.spec === spec) img.src = url;
        }).catch(() => {});
      }
    });
    for (const [key, img] of this.figs.entries()) {
      if (!active.has(key)) { img.remove(); this.figs.delete(key); }
    }
  }

  private placeFigure(img: HTMLImageElement, st: AnyMap, f: AnyMap, token: number): void {
    void token;
    const cx = Number(st.c?.[0] ?? 960), cy = Number(st.c?.[1] ?? 0), py = Number(st.py ?? cy);
    const pos = Number(f.p ?? 0.5), scale = Number(f.s || 1);
    const groupX = pos * 1920 - Math.round(cx) + Math.round(cx * (1 - scale));
    const groupY = -cy + Math.round(py * (1 - scale));
    img.style.left = `${(groupX / 1920 * 100).toFixed(4)}%`;
    img.style.top = `${(groupY / 1080 * 100).toFixed(4)}%`;
    img.style.bottom = 'auto';
    img.style.transform = 'none';
    const applyWidth = () => {
      const nw = img.naturalWidth || Number(st.b?.[f.b]?.w) || 1000;
      img.style.width = `${(nw * scale / 1920 * 100).toFixed(4)}%`;
    };
    if (img.complete && img.naturalWidth > 0) applyWidth();
    else img.onload = () => applyWidth();
  }

  reset(): void {
    this.curBg = '';
    this.curVideo = '';
    this.curToken = -1;
    this.bg.removeAttribute('src');
    this.video.pause();
    this.video.removeAttribute('src');
    this.figLayer.replaceChildren();
    this.figs.clear();
  }

  stopVideo(): void {
    try { this.video.pause(); } catch { /* ignore */ }
  }
}

interface StoryData {
  id?: string;
  resId?: string;
  title?: string;
  rows: AnyMap[];
  targetMap?: Record<string, string>;
}

export class KamipuriStoryPlayer {
  host: HTMLElement;
  options: AnyMap;
  meta: AnyMap;
  root = el('div', 'kp-reader');
  stage = new StageView();
  textPanel = el('div', 'kp-text-panel');
  nameEl = el('div', 'kp-name');
  textEl = el('div', 'kp-text');
  choicesEl = el('div', 'kp-choices');
  toolbar = el('div', 'kp-toolbar');
  jumpSelect = el('select', 'kp-story-jump') as HTMLSelectElement;
  prevStoryBtn = el('button', 'secondary-button', '上一篇') as HTMLButtonElement;
  nextStoryBtn = el('button', 'secondary-button', '下一篇') as HTMLButtonElement;
  backlogBtn = el('button', 'secondary-button', '回放记录') as HTMLButtonElement;
  autoBtn = el('button', 'secondary-button', '自动：关') as HTMLButtonElement;
  backlogPanel = el('div', 'kp-backlog');
  posEl = el('span', '', '');
  controls: StoryControls;
  audio = new AudioBank();
  events = new AbortController();
  data: StoryData = { rows: [] };
  index = 0;
  renderToken = 0;
  history: Array<{ name: string; text: string; voice: string; page: number }> = [];
  navList: AnyMap[] = [];
  autoMode = false;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  currentPosKey = '';
  resolveCache = new Map<string, Promise<string>>();
  destroyed = false;

  constructor(host: HTMLElement, options: AnyMap, metadata: AnyMap = {}) {
    this.host = host;
    this.options = options || {};
    this.meta = metadata || {};
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    this.textPanel.append(this.nameEl, this.textEl, this.choicesEl);
    const barRight = el('div', 'kp-toolbar-group');
    barRight.append(this.prevStoryBtn, this.nextStoryBtn, this.backlogBtn, this.autoBtn);
    this.toolbar.append(this.jumpSelect, barRight);
    this.backlogPanel.hidden = true;
    this.root.append(this.toolbar, this.stage.root, this.textPanel, this.backlogPanel);
    host.append(this.root);
    this.controls = new StoryControls(host, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { position: this.posEl, onError: err => this.onError(err) });
    this.root.append(this.controls.element);

    const signal = this.events.signal;
    this.stage.root.addEventListener('click', e => {
      if ((e.target as HTMLElement).closest('button')) return;
      this.next();
    }, { signal });
    this.textPanel.addEventListener('click', e => {
      if ((e.target as HTMLElement).closest('button')) return;
      this.next();
    }, { signal });
    this.prevStoryBtn.addEventListener('click', () => { void this.jumpRelative(-1); }, { signal });
    this.nextStoryBtn.addEventListener('click', () => { void this.jumpRelative(1); }, { signal });
    this.jumpSelect.addEventListener('change', () => { if (this.jumpSelect.value) void this.openByFile(this.jumpSelect.value); }, { signal });
    this.backlogBtn.addEventListener('click', () => { this.backlogPanel.hidden = !this.backlogPanel.hidden; }, { signal });
    this.autoBtn.addEventListener('click', () => this.toggleAuto(), { signal });
    this.audio.voice.addEventListener('ended', () => { if (this.autoMode) this.scheduleAuto(500); }, { signal });
    document.addEventListener('keydown', e => this.onKey(e), { signal });
    this.populateJumpList();
  }

  private onError(err: Error): void {
    if (typeof this.options.onError === 'function') this.options.onError(err);
  }

  private assetRoot(): string {
    return this.options.assetRoot || '/games/kamipuri_r/library/';
  }

  private resolve = (kind: string, u: string): Promise<string> => {
    const key = `${kind}|${u}`;
    let p = this.resolveCache.get(key);
    if (!p) {
      p = resolveMediaUrl(this.assetRoot(), kind, u);
      this.resolveCache.set(key, p);
      p.catch(() => this.resolveCache.delete(key));
    }
    return p;
  };

  private populateJumpList(): void {
    const allStories = Array.isArray(this.options.library?.stories) ? this.options.library.stories : [];
    const groups = new Map<string, { label: string; items: AnyMap[] }>();
    for (const s of allStories) {
      const key = s.category || 'other';
      if (!groups.has(key)) groups.set(key, { label: s.categoryLabel || key, items: [] });
      groups.get(key)!.items.push(s);
    }
    const wantedId = String(this.meta.id || '');
    this.jumpSelect.replaceChildren();
    for (const [, group] of groups.entries()) {
      const og = document.createElement('optgroup');
      og.label = group.label;
      for (const s of group.items) {
        const opt = new Option(s.title || s.id, String(s.file || ''));
        og.append(opt);
        if (s.id === wantedId) this.navList = group.items;
      }
      this.jumpSelect.append(og);
    }
    if (!this.navList.length) this.navList = allStories;
    this.syncJumpSelection();
  }

  private syncJumpSelection(): void {
    const file = this.meta.file || `stories/${this.data.id || ''}.json`;
    const opts = Array.from(this.jumpSelect.options);
    const found = opts.find(o => o.value === file || (!!this.data.id && o.value.endsWith(`/${this.data.id}.json`)));
    if (found) this.jumpSelect.value = found.value;
    const idx = this.navList.findIndex(s => `stories/${this.data.id}.json` === s.file);
    this.prevStoryBtn.disabled = idx <= 0;
    this.nextStoryBtn.disabled = idx < 0 || idx >= this.navList.length - 1;
  }

  private async openByFile(file: string): Promise<void> {
    this.closeBacklog();
    this.audio.stopAll();
    this.stage.reset();
    const asset = typeof this.options.asset === 'function' ? this.options.asset : (f: string) => this.assetRoot() + f;
    const res = await fetch(asset(file));
    if (!res.ok) throw new Error('剧情文件读取失败。');
    const data = await res.json() as StoryData;
    const found = (this.options.library?.stories || []).find((s: AnyMap) => s.file === file);
    if (found) {
      this.meta = { ...found };
      const titleNode = document.getElementById('story-title');
      if (titleNode && found.title) titleNode.textContent = found.title;
    }
    await this.load(data);
  }

  private async jumpRelative(delta: number): Promise<void> {
    const idx = this.navList.findIndex(s => `stories/${this.data.id}.json` === s.file);
    const target = this.navList[idx + delta];
    if (target) await this.openByFile(target.file);
  }

  async load(data: StoryData): Promise<void> {
    if (this.destroyed) return;
    this.clearAutoTimer();
    this.data = data;
    this.index = 0;
    this.history = [];
    this.backlogPanel.replaceChildren();
    this.currentPosKey = this.options.positionKey || `kamipuri-r-pos-${data.id || 'default'}`;
    try {
      const saved = Number(localStorage.getItem(this.currentPosKey) || 0);
      if (Number.isInteger(saved) && saved >= 0 && saved < (data.rows || []).length) this.index = saved;
    } catch { /* ignore storage */ }
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;
    this.syncJumpSelection();
    await this.renderRow(this.index, false);
  }

  private pushHistory(row: AnyMap): void {
    if (!row.text && !row.name) return;
    const last = this.history[this.history.length - 1];
    if (last && last.page === row.page) return;
    this.history.push({ name: row.name || '', text: row.text || '', voice: row.voice || '', page: Number(row.page || 0) });
    if (this.history.length > 300) this.history.shift();
    this.renderBacklog();
  }

  private renderBacklog(): void {
    this.backlogPanel.replaceChildren();
    for (const item of this.history.slice().reverse()) {
      const row = el('div', 'kp-backlog-item');
      const head = el('div', 'kp-backlog-name', item.name || '　');
      row.append(head, el('div', 'kp-backlog-text', item.text));
      if (item.voice) {
        const btn = el('button', 'secondary-button kp-backlog-voice', '重播语音') as HTMLButtonElement;
        btn.type = 'button';
        btn.addEventListener('click', e => {
          e.stopPropagation();
          this.audio.playVoice(item.voice, this.resolve);
        }, { signal: this.events.signal });
        row.append(btn);
      }
      this.backlogPanel.append(row);
    }
  }

  private closeBacklog(): void { this.backlogPanel.hidden = true; }

  private async renderRow(idx: number, record = true): Promise<void> {
    const rows = this.data.rows || [];
    if (!rows.length || idx < 0 || idx >= rows.length) return;
    this.index = idx;
    const token = ++this.renderToken;
    const row = rows[idx];
    try { localStorage.setItem(this.currentPosKey, String(idx)); } catch { /* ignore */ }

    this.audio.playVoice(row.voice || '', this.resolve);
    this.audio.syncBgm(row.bgm || '', this.resolve);
    this.audio.syncLoopSe(row.seLoop || '', this.resolve);
    this.audio.playSeList(row.se || [], this.resolve);

    await this.stage.render(row, this.resolve, this.options.library?.standStage || {}, token);
    if (token !== this.renderToken || this.destroyed) return;

    this.nameEl.textContent = row.name || '';
    this.nameEl.hidden = !row.name;
    this.textEl.textContent = row.text || '';
    this.choicesEl.replaceChildren();
    if (Array.isArray(row.choices) && row.choices.length) {
      this.textEl.textContent = row.text || '请选择分歧：';
      for (const choice of row.choices) {
        const btn = el('button', 'secondary-button kp-choice', choice.label || choice.target) as HTMLButtonElement;
        btn.type = 'button';
        btn.dataset.choiceTarget = choice.target;
        btn.addEventListener('click', e => {
          e.stopPropagation();
          void this.chooseTarget(choice.target);
        }, { signal: this.events.signal });
        this.choicesEl.append(btn);
      }
    }
    this.posEl.textContent = `${idx + 1} / ${rows.length}${idx === rows.length - 1 ? '（本篇完）' : ''}`;
    this.controls.previous.disabled = idx === 0;
    this.controls.next.disabled = idx >= rows.length - 1;
    if (record) this.pushHistory(row);
    if (this.autoMode && !(row.choices && row.choices.length)) {
      const fallbackMs = Math.max(2600, (row.text || '').length * 110);
      if (row.voice) this.scheduleAuto(Math.max(8000, fallbackMs * 2));
      else this.scheduleAuto(fallbackMs);
    }
  }

  private async chooseTarget(target: string): Promise<void> {
    const map = this.data.targetMap || {};
    const file = map[target] || map[`${target}.json`] || map[target.split('/').pop() || ''];
    if (file) await this.openByFile(file);
    else this.onError(new Error(`未收录分支剧情：${target}`));
  }

  next(): void {
    const rows = this.data.rows || [];
    if (this.index < rows.length - 1 && !(rows[this.index].choices?.length)) {
      void this.renderRow(this.index + 1);
    }
  }

  prev(): void {
    if (this.index > 0) void this.renderRow(this.index - 1);
  }

  restart(): void {
    void this.renderRow(0);
  }

  private scheduleAuto(delayMs: number): void {
    this.clearAutoTimer();
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      if (this.autoMode && !this.destroyed) this.next();
    }, delayMs);
  }

  private clearAutoTimer(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private toggleAuto(): void {
    this.autoMode = !this.autoMode;
    this.autoBtn.textContent = `自动：${this.autoMode ? '开' : '关'}`;
    this.autoBtn.classList.toggle('kp-active', this.autoMode);
    if (this.autoMode) this.scheduleAuto(1500);
    else this.clearAutoTimer();
  }

  private onKey(e: KeyboardEvent): void {
    const dialog = this.host.closest('dialog');
    if (dialog && !dialog.open) return;
    const tag = (e.target as HTMLElement | null)?.tagName || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); this.next(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev(); }
  }

  fail(error: Error): void {
    this.textEl.textContent = error.message;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderToken++;
    try { this.clearAutoTimer(); } catch { /* ignore */ }
    try { this.events.abort(); } catch { /* ignore */ }
    try { this.audio.stopAll(); } catch { /* ignore */ }
    try { this.stage.reset(); } catch { /* ignore */ }
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.root.remove();
  }
}
