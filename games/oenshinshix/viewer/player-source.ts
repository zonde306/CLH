import { StageRenderer, cleanScriptText } from './player-stage.ts';
import type { SpriteEntry, StoryManifest } from './player-stage.ts';

declare global {
  interface Window { __activeOenshinPlayer?: OenshinStoryPlayer }
}

interface BacklogItem { name: string; text: string }

const CMD = {
  UPDATE_VIEW: 0, SET: 1, DISPLAY: 2, POS: 3, Z_INDEX: 4, MOVE: 5, ROTATION: 6,
  SCALE: 8, SCALE_ANIM: 9, FADE_IN: 10, FADE_OUT: 11, PLAY: 12, STOP: 13, WAIT: 14,
  CLICK: 15, SELECT: 16, JUMP: 17, MESSAGE_DISPLAY: 18, MESSAGE_CLEAR: 19,
  Z_CUSTOM: 20, SET_MOTION: 22, SET_EMOTION: 23, SET_COLOR_RGB: 32, SCREEN_CHANGE: 34,
  SCREEN_CLEAR: 35, AUDIO_FADE_IN: 37, AUDIO_FADE_OUT: 38, SHAKE: 39, LOOP_SHAKE: 40,
  STOP_LOOP_SHAKE: 41, SET_STILL: 42, SET_BG: 43, HIGHLIGHT: 46
};

function btn(label: string, cls = ''): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `os-btn ${cls}`.trim();
  b.textContent = label;
  return b;
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

function emptyManifest(): StoryManifest {
  return { bg: {}, still: {}, sprite: {}, chara: {}, stillAnim: {}, bgm: {}, se: {}, vo: {} };
}

export class OenshinStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  root!: HTMLDivElement;
  stage: StageRenderer;
  data: { id?: string; title?: string; tokens: any[]; loadData?: any[]; manifest?: StoryManifest } | null = null;
  index = 0;
  lineToIndex = new Map<number, number>();
  currentSpeaker = '';
  currentText = '';
  backlog: BacklogItem[] = [];
  waitingClick = false;
  running = false;
  ready = false;
  loadPromise: Promise<void> | null = null;
  destroyed = false;
  autoMode = false;
  skipMode = false;
  ended = false;
  gen = 0;
  typeTimer: ReturnType<typeof setInterval> | null = null;
  typeFull = '';
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  choiceResolver: ((value: number) => void) | null = null;

  topTitle!: HTMLDivElement;
  viewport!: HTMLDivElement;
  textBox!: HTMLDivElement;
  speakerEl!: HTMLDivElement;
  textEl!: HTMLDivElement;
  nextEl!: HTMLSpanElement;
  rangeEl!: HTMLInputElement;
  posLabel!: HTMLSpanElement;
  autoBtn!: HTMLButtonElement;
  skipBtn!: HTMLButtonElement;
  muteBtn!: HTMLButtonElement;
  endOverlay: HTMLDivElement | null = null;
  modal: HTMLDialogElement | null = null;

  constructor(host: HTMLElement, options: any, metadata: any) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    (host as HTMLElement & { __oenshinPlayer?: OenshinStoryPlayer }).__oenshinPlayer = this;
    window.__activeOenshinPlayer = this;

    this.root = document.createElement('div');
    this.root.className = 'os-reader';

    const topbar = document.createElement('div');
    topbar.className = 'os-topbar';
    this.topTitle = document.createElement('div');
    this.topTitle.className = 'os-title';
    this.topTitle.textContent = this.metadata?.title || '剧情播放';
    const controls = document.createElement('div');
    controls.className = 'os-controls';

    this.autoBtn = btn('自动');
    this.autoBtn.addEventListener('click', () => this.toggleAuto());
    this.skipBtn = btn('快进');
    this.skipBtn.addEventListener('click', () => this.toggleSkip());
    const backlogBtn = btn('台词记录');
    backlogBtn.addEventListener('click', () => this.openBacklog());
    this.muteBtn = btn('静音');
    this.muteBtn.addEventListener('click', () => {
      this.stage.setMuted(!this.stage.muted);
      this.muteBtn.classList.toggle('active', this.stage.muted);
      this.muteBtn.textContent = this.stage.muted ? '已静音' : '静音';
    });
    const fullBtn = btn('全屏');
    fullBtn.addEventListener('click', () => {
      const wrap = this.root.querySelector('.os-viewport-wrap') as HTMLElement | null;
      if (!wrap) return;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {});
    });
    controls.append(this.autoBtn, this.skipBtn, backlogBtn, this.muteBtn, fullBtn);
    topbar.append(this.topTitle, controls);
    this.root.appendChild(topbar);

    this.stage = new StageRenderer(this.root, { asset: (rel: string) => this.assetUrl(rel) });
    this.viewport = this.stage.viewportEl;

    this.textBox = document.createElement('div');
    this.textBox.className = 'os-textbox';
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'os-speaker';
    this.textEl = document.createElement('div');
    this.textEl.className = 'os-text';
    this.nextEl = document.createElement('span');
    this.nextEl.className = 'os-next';
    this.nextEl.textContent = '▼';
    this.nextEl.hidden = true;
    this.textBox.append(this.speakerEl, this.textEl, this.nextEl);
    this.viewport.appendChild(this.textBox);
    this.host.appendChild(this.root);

    const bottom = document.createElement('div');
    bottom.className = 'os-bottombar';
    this.rangeEl = document.createElement('input');
    this.rangeEl.type = 'range';
    this.rangeEl.min = '0';
    this.rangeEl.max = '100';
    this.rangeEl.value = '0';
    this.rangeEl.title = '拖动跳转到对应演出位置（自动重现此前场景状态）';
    this.posLabel = document.createElement('span');
    this.posLabel.textContent = '0 / 0';
    const jumpBtn = btn('跳转');
    jumpBtn.addEventListener('click', () => this.seekTo(Number(this.rangeEl.value) || 0));
    this.rangeEl.addEventListener('change', () => this.seekTo(Number(this.rangeEl.value) || 0));
    const restartBtn = btn('从头播放');
    restartBtn.addEventListener('click', () => this.seekTo(0));
    bottom.append(this.rangeEl, this.posLabel, jumpBtn, restartBtn);
    this.root.appendChild(bottom);

    this.viewport.addEventListener('click', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (target && target.closest('.os-choices')) return;
      this.click();
    });
  }

  private assetUrl(rel: string): string {
    const fn = this.options?.asset;
    if (typeof fn === 'function') return fn(rel);
    const root = this.options?.assetRoot || '';
    return `${root}${rel.split('/').map(encodeURIComponent).join('/')}`;
  }

  load(data: any): Promise<void> {
    if (!data || !Array.isArray(data.tokens)) return Promise.reject(new Error('剧本文件格式无效。'));
    const task = this.loadInternal(data);
    this.loadPromise = task;
    return task;
  }

  async loadInternal(data: any): Promise<void> {
    this.ready = false;
    this.data = data;
    this.lineToIndex.clear();
    data.tokens.forEach((t: any, i: number) => {
      if (typeof t?.line === 'number' && !this.lineToIndex.has(t.line)) this.lineToIndex.set(t.line, i);
    });
    this.stage.setManifest(data.manifest || emptyManifest());
    if (data.title) this.topTitle.textContent = data.title;
    this.rangeEl.max = String(Math.max(1, data.tokens.length));

    const m = data.manifest || emptyManifest();
    const sprites: SpriteEntry[] = [...Object.values(m.bg || {}) as SpriteEntry[], ...Object.values(m.still || {}) as SpriteEntry[]];
    const preloadTask = this.stage.preloadAll(Object.values(m.chara || {}), Object.values(m.stillAnim || {}), sprites);
    await Promise.race([preloadTask, sleep(10000)]);
    if (this.destroyed) return;
    await this.seekTo(0);
    if (!this.destroyed) this.ready = true;
  }

  fail(error: unknown) {
    const msg = (error as Error)?.message || String(error);
    this.textEl.textContent = `播放出错：${msg}`;
  }

  private clearTimers() {
    if (this.typeTimer !== null) { clearInterval(this.typeTimer); this.typeTimer = null; }
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private renderFullText() {
    this.textEl.textContent = this.currentText;
    if (this.currentSpeaker) {
      this.speakerEl.textContent = this.currentSpeaker;
      this.speakerEl.classList.remove('hidden');
    } else {
      this.speakerEl.textContent = '';
      this.speakerEl.classList.add('hidden');
    }
  }

  private startTypewriter(full: string) {
    if (this.typeTimer !== null) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typeFull = full;
    this.renderFullText();
    if (this.skipMode || !full) return;
    let pos = 0;
    this.textEl.textContent = '';
    this.typeTimer = setInterval(() => {
      pos += 2;
      if (pos >= full.length) {
        this.textEl.textContent = full;
        if (this.typeTimer !== null) { clearInterval(this.typeTimer); this.typeTimer = null; }
        this.typeFull = '';
      } else {
        this.textEl.textContent = full.slice(0, pos);
      }
    }, 22);
  }

  private finishTyping() {
    if (this.typeTimer === null) return;
    clearInterval(this.typeTimer);
    this.typeTimer = null;
    if (this.typeFull) this.textEl.textContent = this.typeFull;
    this.typeFull = '';
  }

  private commitLine() {
    const text = this.currentText.trim();
    if (!text) return;
    const last = this.backlog[this.backlog.length - 1];
    if (!last || last.text !== text || last.name !== this.currentSpeaker) {
      this.backlog.push({ name: this.currentSpeaker, text });
      if (this.backlog.length > 600) this.backlog.shift();
    }
  }

  private showEnd() {
    this.ended = true;
    this.waitingClick = false;
    this.nextEl.hidden = true;
    this.commitLine();
    this.stage.stopVo();
    if (this.endOverlay) this.endOverlay.remove();
    const ov = document.createElement('div');
    ov.className = 'os-end-overlay';
    const h = document.createElement('h3');
    h.textContent = '剧情播放完毕';
    const row = document.createElement('div');
    row.style.display = 'flex';
    row.style.gap = '12px';
    const again = btn('重新播放');
    again.addEventListener('click', ev => { ev.stopPropagation(); ov.remove(); this.seekTo(0); });
    const closeB = btn('关闭');
    closeB.addEventListener('click', ev => {
      ev.stopPropagation();
      const dlg = this.host.closest('dialog');
      if (dlg) dlg.close();
    });
    row.append(again, closeB);
    ov.append(h, row);
    this.viewport.appendChild(ov);
    this.endOverlay = ov;
    this.updateProgressUi();
  }

  private updateProgressUi() {
    const total = this.data?.tokens?.length || 0;
    this.rangeEl.value = String(Math.min(this.index, total));
    this.posLabel.textContent = `${this.index} / ${total}`;
  }

  private savePosition() {
    try {
      const key = this.options?.positionKey;
      if (key) localStorage.setItem(String(key), String(this.index));
    } catch { void 0; }
  }

  private scheduleAuto() {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if ((!this.autoMode && !this.skipMode) || !this.waitingClick) return;
    const delay = this.skipMode ? 90 : Math.min(3200, Math.max(900, this.currentText.length * 65));
    this.autoTimer = setTimeout(async () => {
      this.autoTimer = null;
      if (!this.waitingClick || this.destroyed) return;
      if (!this.skipMode && this.stage.voiceBusy()) {
        // 语音播放完再进下一句（上限再等 8 秒兜底）
        for (let i = 0; i < 40 && this.stage.voiceBusy() && this.autoMode && !this.destroyed; i++) await sleep(200);
      }
      if (this.waitingClick && !this.destroyed) this.click();
    }, delay);
  }

  toggleAuto() {
    this.autoMode = !this.autoMode;
    if (this.autoMode) this.skipMode = false;
    this.autoBtn.classList.toggle('active', this.autoMode);
    this.skipBtn.classList.remove('active');
    if (this.autoMode && this.waitingClick) {
      if (this.typeTimer !== null) this.finishTyping();
      this.scheduleAuto();
    }
  }

  toggleSkip() {
    this.skipMode = !this.skipMode;
    if (this.skipMode) this.autoMode = false;
    this.skipBtn.classList.toggle('active', this.skipMode);
    this.autoBtn.classList.remove('active');
    if (this.skipMode && this.waitingClick) this.click();
  }

  click() {
    if (this.destroyed || !this.data) return;
    if (this.endOverlay) return;
    if (this.typeTimer !== null && !this.skipMode) {
      this.finishTyping();
      if (!this.waitingClick) return;
      return;
    }
    if (!this.waitingClick && this.running) return;
    this.waitingClick = false;
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    this.nextEl.hidden = true;
    this.stage.stopVo();
    this.updateProgressUi();
    void this.runLoop();
  }

  async seekTo(tokenIndex: number): Promise<void> {
    if (this.destroyed || !this.data) return;
    this.gen++;
    const myGen = this.gen;
    this.running = false;
    this.clearTimers();
    this.stage.resetStage();
    if (this.endOverlay) { this.endOverlay.remove(); this.endOverlay = null; }
    this.backlog = [];
    this.currentSpeaker = '';
    this.currentText = '';
    this.waitingClick = false;
    this.ended = false;
    this.nextEl.hidden = true;
    this.textEl.textContent = '';
    this.speakerEl.classList.add('hidden');

    const total = this.data.tokens.length;
    const target = Math.max(0, Math.min(total, Math.floor(tokenIndex)));
    let lastBgm: string | null = null;

    // 先无耗时重演 0..target 的指令，完整重建舞台状态（立绘、位置、表情、明暗、背景、H动画、文本）
    for (let i = 0; i < target; i++) {
      if (this.destroyed || myGen !== this.gen) return;
      const t = this.data.tokens[i];
      if (t?.type === 0) this.applyTextToken(t, true);
      else if (t?.type === 1) {
        if (t.commandIdx === CMD.PLAY && String(t.params?.[0]) === 'bgm') lastBgm = String(t.params?.[3] ?? '');
        if (t.commandIdx === CMD.AUDIO_FADE_IN) {
          const bgmParam = (t.params || []).map(String).find((s: string) => (this.data?.manifest?.bgm || {})[s]);
          if (bgmParam) lastBgm = bgmParam;
        }
        if (t.commandIdx === CMD.STOP && String(t.params?.[0]) === 'bgm') lastBgm = null;
        this.execCommand(t, true, false);
      }
    }
    if (lastBgm) this.stage.playBgm(lastBgm);
    this.renderFullText();
    this.index = target;
    this.updateProgressUi();
    await this.runLoop();
  }

  private applyTextToken(t: any, quiet: boolean) {
    const name = cleanScriptText(t.name || '');
    const msg = cleanScriptText(t.message || '');
    const tt = t.textType === undefined || t.textType === null ? 0 : Number(t.textType);
    if (tt === 2) {
      this.currentText = this.currentText ? `${this.currentText}${msg}` : msg;
    } else {
      if (tt !== 0 || this.currentText) this.commitLine();
      this.currentText = msg;
      if (name) this.currentSpeaker = name;
    }
    if (name && tt === 0) this.currentSpeaker = name;
    if (!quiet) {
      this.renderFullText();
      this.startTypewriter(this.currentText);
    }
  }

  private execCommand(t: any, instant: boolean, allowAudio: boolean): number | null {
    const p: any[] = Array.isArray(t.params) ? t.params : [];
    const manifest = this.data?.manifest || emptyManifest();
    switch (t.commandIdx) {
      case CMD.UPDATE_VIEW: break;
      case CMD.SET: {
        const kind = String(p[0] || '');
        if (kind === 'chara') this.stage.charaCmd('set', p, instant);
        else if (kind === 'bg') this.stage.setBg(String(p[3] ?? ''));
        else if (kind === 'still') this.stage.setStill('still', String(p[3] ?? ''));
        else if (kind === 'sprite') this.stage.setStill('sprite', String(p[3] ?? ''));
        break;
      }
      case CMD.DISPLAY: {
        const kind = String(p[0] || '');
        if (kind === 'chara') this.stage.charaCmd('display', p, instant);
        else if ((kind === 'still' || kind === 'sprite') && Number(p[2]) === 1) {
          const slotSt = this.stage.stillFile;
          void slotSt;
        }
        break;
      }
      case CMD.POS: if (String(p[0]) === 'chara') this.stage.charaCmd('pos', p, instant); break;
      case CMD.Z_INDEX: if (String(p[0]) === 'chara') this.stage.charaCmd('z', p, instant); break;
      case CMD.MOVE: if (String(p[0]) === 'chara') this.stage.charaCmd('move', p, instant); break;
      case CMD.ROTATION: if (String(p[0]) === 'chara') this.stage.charaCmd('rotation', p, instant); break;
      case CMD.SCALE: if (String(p[0]) === 'chara') this.stage.charaCmd('scale', p, instant); break;
      case CMD.SCALE_ANIM: if (String(p[0]) === 'chara') this.stage.charaCmd('scale_anim', p, instant); break;
      case CMD.FADE_IN: if (String(p[0]) === 'chara') this.stage.charaCmd('fade_in', p, instant); break;
      case CMD.FADE_OUT: if (String(p[0]) === 'chara') this.stage.charaCmd('fade_out', p, instant); break;
      case CMD.PLAY: {
        const kind = String(p[0] || '');
        const id = String(p[3] ?? p[2] ?? '');
        if (!id) break;
        if (kind === 'bgm') { if (allowAudio) this.stage.playBgm(id); }
        else if (kind === 'vo') { if (allowAudio) this.stage.playVo(id); }
        else if (kind === 'se') { if (allowAudio) this.stage.playSe(id); }
        break;
      }
      case CMD.STOP: {
        const kind = String(p[0] || '');
        if (kind === 'bgm') this.stage.stopBgm();
        else if (kind === 'vo') this.stage.stopVo();
        else if (kind === 'se') this.stage.stopSe();
        break;
      }
      case CMD.MESSAGE_DISPLAY: {
        this.textBox.classList.toggle('hidden', Number(p[0]) === 1);
        break;
      }
      case CMD.MESSAGE_CLEAR:
        this.currentText = '';
        this.currentSpeaker = '';
        if (!instant) this.textEl.textContent = '';
        break;
      case CMD.SET_EMOTION: if (String(p[0]) === 'chara') this.stage.charaCmd('emotion', p, instant); break;
      case CMD.SET_COLOR_RGB: {
        if (String(p[0] || '') === 'bg' && p.length >= 6) {
          const avg = ((Number(p[3]) || 0) + (Number(p[4]) || 0) + (Number(p[5]) || 0)) / 3;
          const bright = Math.max(0.3, Math.min(1.8, 1 + avg / 255));
          this.stage.bgLayer.style.filter = `brightness(${bright.toFixed(3)})`;
        }
        break;
      }
      case CMD.SCREEN_CHANGE: this.stage.flash(Number(p[0]) === 1 ? '#000000' : '#ffffff', 0.7, 280); break;
      case CMD.SCREEN_CLEAR: this.stage.clearChars(); this.stage.clearStill(); break;
      case CMD.AUDIO_FADE_IN: {
        if (allowAudio) {
          const bgmParam = p.map(String).find(s => manifest.bgm && manifest.bgm[s]);
          if (bgmParam) this.stage.playBgm(bgmParam);
        }
        break;
      }
      case CMD.AUDIO_FADE_OUT: this.stage.stopBgm(); break;
      case CMD.SHAKE: this.stage.shake(Number(p[1]) || 400); break;
      case CMD.LOOP_SHAKE: this.stage.shake(900); break;
      case CMD.STOP_LOOP_SHAKE: this.viewport.classList.remove('os-shake'); break;
      case CMD.SET_STILL: this.stage.setStillAnimMode(String(p[0] ?? ''), String(p[1] || 'wait1')); break;
      case CMD.SET_BG: {
        const val = String(p[0] ?? '');
        if (val.startsWith('#') || val.startsWith('rgb')) this.stage.setBgColor(val);
        break;
      }
      case CMD.HIGHLIGHT: this.stage.highlight(p); break;
      case CMD.SELECT: break;
      case CMD.JUMP: {
        for (const cand of [p[0], p[1], p[2]]) {
          const n = Number(cand);
          if (Number.isInteger(n) && this.lineToIndex.has(n)) return this.lineToIndex.get(n)!;
          if (Number.isInteger(n) && n >= 0 && n < (this.data?.tokens?.length || 0) && cand !== p[1]) return n;
        }
        break;
      }
      default: break;
    }
    void p;
    return null;
  }

  private runLoop(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    const myGen = this.gen;
    return this.runLoopInner(myGen).finally(() => { this.running = false; });
  }

  private async runLoopInner(myGen: number): Promise<void> {
    const tokens = this.data?.tokens || [];
    let steps = 0;
    while (!this.destroyed && myGen === this.gen && this.index < tokens.length) {
      if (++steps > 15000) break;
      const t = tokens[this.index++];
      if (t?.type === 0) {
        this.applyTextToken(t, false);
        continue;
      }
      if (t?.type === 1) {
        if (t.commandIdx === CMD.WAIT) {
          if (!this.skipMode) {
            const ms = Math.min(Number(t.params?.[0]) || 60, 500);
            if (ms > 0) await sleep(ms);
          }
          continue;
        }
        if (t.commandIdx === CMD.CLICK) {
          this.commitLine();
          this.waitingClick = true;
          this.nextEl.hidden = false;
          this.savePosition();
          this.updateProgressUi();
          this.scheduleAuto();
          return;
        }
        const jumpTo = this.execCommand(t, false, true);
        if (jumpTo !== null && jumpTo >= 0 && jumpTo < tokens.length && jumpTo !== this.index) {
          this.index = jumpTo;
        }
        continue;
      }
    }
    if (myGen === this.gen && !this.destroyed && this.index >= tokens.length) this.showEnd();
  }

  async openBacklog() {
    if (this.modal) this.modal.remove();
    this.commitLine();
    const modal = document.createElement('dialog');
    modal.className = 'os-backlog-dlg';
    modal.setAttribute('aria-label', '台词记录');
    const panel = modal;
    const head = document.createElement('div');
    head.className = 'os-modal-head';
    const h = document.createElement('span');
    h.textContent = `台词记录（${this.backlog.length} 条）`;
    const close = btn('关闭');
    const closeModal = () => { if (modal.open) modal.close(); modal.remove(); if (this.modal === modal) this.modal = null; };
    close.addEventListener('click', closeModal);
    modal.addEventListener('close', () => { if (this.modal === modal) this.modal = null; modal.remove(); });
    modal.addEventListener('click', e => {
      const rect = modal.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) closeModal();
    });
    head.append(h, close);
    const list = document.createElement('div');
    list.className = 'os-backlog-list';
    for (const item of [...this.backlog].reverse()) {
      const row = document.createElement('div');
      row.className = 'os-backlog-item';
      const n = document.createElement('div');
      n.className = 'os-backlog-name';
      n.textContent = item.name || '（旁白）';
      const m = document.createElement('div');
      m.className = 'os-backlog-msg';
      m.textContent = item.text;
      row.append(n, m);
      list.appendChild(row);
    }
    if (!this.backlog.length) list.textContent = '暂无台词记录。';
    panel.appendChild(head);
    panel.appendChild(list);
    this.root.appendChild(modal);
    this.modal = modal;
    modal.showModal();
  }

  getState() {
    return {
      id: this.data?.id || this.metadata?.id || '',
      title: this.topTitle.textContent,
      index: this.index,
      total: this.data?.tokens?.length || 0,
      speaker: this.currentSpeaker,
      text: this.currentText,
      displayedText: this.textEl?.textContent || '',
      waitingClick: this.waitingClick,
      typing: this.typeTimer !== null,
      autoMode: this.autoMode,
      skipMode: this.skipMode,
      ended: this.ended,
      backlogCount: this.backlog.length,
      stage: this.stage.stats()
    };
  }

  destroy() {
    this.destroyed = true;
    this.gen++;
    this.clearTimers();
    if (this.choiceResolver) { this.choiceResolver(-1); this.choiceResolver = null; }
    if (this.modal) { if (this.modal.open) this.modal.close(); this.modal.remove(); this.modal = null; }
    this.stage.destroy();
    this.root.remove();
    try {
      if (window.__activeOenshinPlayer === this) window.__activeOenshinPlayer = undefined;
      (this.host as HTMLElement & { __oenshinPlayer?: OenshinStoryPlayer }).__oenshinPlayer = undefined;
    } catch { void 0; }
  }
}
