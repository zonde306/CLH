import { libraryUrl } from './video-player.ts';

const imgLoaded = (img: HTMLImageElement, src: string) => new Promise<void>(resolve => {
  if (!src) { resolve(); return; }
  const timer = setTimeout(() => resolve(), 8000);
  const done = () => { clearTimeout(timer); resolve(); };
  img.onload = done;
  img.onerror = done;
  img.src = src;
  if (img.complete && img.naturalWidth > 0) done();
});

export class RenkakoukiStoryPlayer {
  host: HTMLElement;
  options: any;
  data: any = null;
  rows: any[] = [];
  index = 0;
  destroyed = false;
  loadSeq = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  currentBgmKey = '';
  currentVoiceKey = '';
  private state = { bgKey: '', leftKey: '', rightKey: '', cgKey: '' };

  private rootEl: HTMLElement;
  private stageEl: HTMLElement;
  private bgEl: HTMLImageElement;
  private cgEl: HTMLImageElement;
  private leftImg: HTMLImageElement;
  private rightImg: HTMLImageElement;
  private titleCardEl: HTMLElement;
  private speakerEl: HTMLElement;
  private textEl: HTMLElement;
  private counterEl: HTMLElement;
  private progressEl: HTMLInputElement;
  private autoBtn: HTMLButtonElement;
  private bgmAudio: HTMLAudioElement;
  private voiceAudio: HTMLAudioElement;
  private keyHandler: (ev: KeyboardEvent) => void;

  constructor(host: HTMLElement, options: any) {
    this.host = host;
    this.options = options || {};
    this.host.classList.add('rk-reader');
    this.host.tabIndex = 0;

    this.rootEl = document.createElement('div');
    this.rootEl.className = 'rk-root';

    this.stageEl = document.createElement('div');
    this.stageEl.className = 'rk-stage';
    this.stageEl.setAttribute('role', 'button');
    this.stageEl.setAttribute('aria-label', '剧情舞台（点击推进剧情）');

    this.bgEl = document.createElement('img');
    this.bgEl.className = 'rk-bg';
    this.bgEl.alt = '剧情背景';
    this.bgEl.draggable = false;

    this.cgEl = document.createElement('img');
    this.cgEl.className = 'rk-cg';
    this.cgEl.alt = '剧情 CG';
    this.cgEl.hidden = true;
    this.cgEl.draggable = false;

    const castLayer = document.createElement('div');
    castLayer.className = 'rk-cast';
    this.leftImg = document.createElement('img');
    this.leftImg.className = 'rk-char rk-left';
    this.leftImg.hidden = true;
    this.leftImg.draggable = false;
    this.rightImg = document.createElement('img');
    this.rightImg.className = 'rk-char rk-right';
    this.rightImg.hidden = true;
    this.rightImg.draggable = false;
    castLayer.append(this.leftImg, this.rightImg);

    this.titleCardEl = document.createElement('div');
    this.titleCardEl.className = 'rk-title-card';
    this.titleCardEl.hidden = true;

    const hud = document.createElement('div');
    hud.className = 'rk-hud';
    this.counterEl = document.createElement('span');
    this.counterEl.className = 'rk-counter';
    hud.append(this.counterEl);

    const dialogue = document.createElement('div');
    dialogue.className = 'rk-dialogue';
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'rk-speaker';
    this.textEl = document.createElement('div');
    this.textEl.className = 'rk-text';
    const hint = document.createElement('div');
    hint.className = 'rk-hint';
    hint.textContent = '▼ 点击画面 / 空格键 推进';
    dialogue.append(this.speakerEl, this.textEl, hint);

    this.stageEl.append(this.bgEl, this.cgEl, castLayer, this.titleCardEl, hud, dialogue);
    this.stageEl.addEventListener('click', () => { this.unlockAudio(); this.next(); });

    const controls = document.createElement('div');
    controls.className = 'rk-controls';
    const prevBtn = this.makeButton('◀ 上一句', () => this.prev());
    const nextBtn = this.makeButton('下一句 ▶', () => this.next());
    this.autoBtn = this.makeButton('自动播放', () => this.toggleAuto());
    const voiceBtn = this.makeButton('语音：开', () => {
      this.voiceEnabled = !this.voiceEnabled;
      voiceBtn.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
      if (this.voiceEnabled) this.applyVoice(this.rows[this.index]?.voice || '');
      else this.voiceAudio.pause();
    });
    const bgmBtn = this.makeButton('BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      bgmBtn.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
      if (this.bgmEnabled) this.applyBgm(this.currentBgmKey || this.rows[this.index]?.bgm || '');
      else this.bgmAudio.pause();
    });
    this.progressEl = document.createElement('input');
    this.progressEl.type = 'range';
    this.progressEl.className = 'rk-progress';
    this.progressEl.min = '0';
    this.progressEl.value = '0';
    this.progressEl.setAttribute('aria-label', '剧情进度');
    this.progressEl.addEventListener('input', () => this.goTo(Number(this.progressEl.value)));
    controls.append(prevBtn, nextBtn, this.autoBtn, voiceBtn, bgmBtn, this.progressEl);

    this.bgmAudio = document.createElement('audio');
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';
    this.voiceAudio = document.createElement('audio');
    this.voiceAudio.preload = 'auto';

    this.bgmAudio.className = 'rk-bgm-audio';
    this.voiceAudio.className = 'rk-voice-audio';
    this.bgmAudio.hidden = true;
    this.voiceAudio.hidden = true;
    this.rootEl.append(this.stageEl, controls, this.bgmAudio, this.voiceAudio);
    this.host.replaceChildren(this.rootEl);

    this.keyHandler = ev => {
      if (this.destroyed) return;
      const tag = (ev.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key === 'ArrowRight' || ev.key === ' ' || ev.key === 'Enter') {
        ev.preventDefault();
        this.unlockAudio();
        this.next();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        this.prev();
      }
    };
    window.addEventListener('keydown', this.keyHandler);
  }

  private makeButton(label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rk-btn';
    b.textContent = label;
    b.addEventListener('click', ev => { ev.stopPropagation(); this.unlockAudio(); onClick(); });
    return b;
  }

  private localImageRel(key: string): string {
    if (!key) return '';
    return this.data?.media?.images?.[key] || '';
  }

  private localAudioRel(key: string): string {
    if (!key) return '';
    return this.data?.media?.audio?.[key] || '';
  }

  private assetRoot(): string { return String(this.options.assetRoot || ''); }
  private assetFn(rel: string): string {
    if (typeof this.options.asset === 'function') return this.options.asset(rel);
    return libraryUrl(this.assetRoot(), rel);
  }

  private async resolveImageSrc(key: string, _seq: number): Promise<string> {
    if (!key) return '';
    const rel = this.localImageRel(key);
    if (!rel) return '';
    return this.assetFn(rel);
  }

  private unlockAudio() {
    if (this.bgmEnabled && this.bgmAudio.src && this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
  }

  private applyBgm(key: string, force = false) {
    if (!key) return;
    if (key === this.currentBgmKey && !force) return;
    this.currentBgmKey = key;
    if (!this.bgmEnabled) return;
    const rel = this.localAudioRel(key);
    if (!rel) return;
    this.bgmAudio.src = this.assetFn(rel);
    this.bgmAudio.dataset.key = key;
    this.bgmAudio.play().catch(() => {});
  }

  private applyVoice(key: string) {
    this.voiceAudio.pause();
    this.currentVoiceKey = key || '';
    if (!key || !this.voiceEnabled) return;
    const rel = this.localAudioRel(key);
    if (!rel) return;
    this.voiceAudio.src = this.assetFn(rel);
    this.voiceAudio.dataset.key = key;
    this.voiceAudio.currentTime = 0;
    this.voiceAudio.play().catch(() => {});
  }

  private async renderRow(i: number, playVoice = true) {
    if (this.destroyed || !this.rows.length) return;
    this.index = Math.max(0, Math.min(this.rows.length - 1, i));
    const row = this.rows[this.index];
    const seq = ++this.loadSeq;
    this.rootEl.dataset.index = String(this.index);
    this.rootEl.dataset.total = String(this.rows.length);
    this.stageEl.dataset.rowId = String(row.id);

    const bgKey = row.bg || '';
    const leftKey = row.left || '';
    const rightKey = row.right || '';
    const cgKey = row.cg || '';

    if (bgKey !== this.state.bgKey || !this.bgEl.src) {
      this.state.bgKey = bgKey;
      const src = await this.resolveImageSrc(bgKey, seq);
      if (seq !== this.loadSeq || this.destroyed) return;
      await imgLoaded(this.bgEl, src);
      if (seq !== this.loadSeq || this.destroyed) return;
      this.bgEl.dataset.key = bgKey;
    }

    if (leftKey !== this.state.leftKey || (leftKey && this.leftImg.hidden)) {
      this.state.leftKey = leftKey;
      if (leftKey) {
        const src = await this.resolveImageSrc(leftKey, seq);
        if (seq !== this.loadSeq || this.destroyed) return;
        this.leftImg.hidden = false;
        await imgLoaded(this.leftImg, src);
        this.leftImg.dataset.key = leftKey;
      } else { this.leftImg.hidden = true; this.leftImg.removeAttribute('src'); }
    }

    if (rightKey !== this.state.rightKey || (rightKey && this.rightImg.hidden)) {
      this.state.rightKey = rightKey;
      if (rightKey) {
        const src = await this.resolveImageSrc(rightKey, seq);
        if (seq !== this.loadSeq || this.destroyed) return;
        this.rightImg.hidden = false;
        await imgLoaded(this.rightImg, src);
        this.rightImg.dataset.key = rightKey;
      } else { this.rightImg.hidden = true; this.rightImg.removeAttribute('src'); }
    }

    if (cgKey) {
      if (cgKey !== this.state.cgKey || this.cgEl.hidden) {
        this.state.cgKey = cgKey;
        const src = await this.resolveImageSrc(cgKey, seq);
        if (seq !== this.loadSeq || this.destroyed) return;
        this.cgEl.hidden = false;
        await imgLoaded(this.cgEl, src);
      }
    } else if (!this.cgEl.hidden) {
      this.cgEl.hidden = true;
      this.state.cgKey = '';
    }
    if (seq !== this.loadSeq || this.destroyed) return;

    this.speakerEl.textContent = row.titleCard ? '' : (row.name || '');
    this.speakerEl.hidden = !this.speakerEl.textContent;
    this.textEl.textContent = row.text || (row.titleCard ? '' : '');
    this.titleCardEl.textContent = row.titleCard || '';
    this.titleCardEl.hidden = !row.titleCard;
    this.rootEl.dataset.titleCard = row.titleCard ? '1' : '0';

    this.counterEl.textContent = `${this.index + 1} / ${this.rows.length}`;
    this.progressEl.max = String(Math.max(0, this.rows.length - 1));
    this.progressEl.value = String(this.index);

    this.applyBgm(row.bgm || '');
    if (playVoice) this.applyVoice(row.voice || '');
    this.preloadAround(this.index);
    this.rootEl.dataset.ready = '1';
    this.stageEl.dataset.ready = '1';

    if (this.options.positionKey) {
      try { localStorage.setItem(this.options.positionKey, String(this.index)); } catch { /* ignore */ }
    }
    if (this.autoPlay) this.scheduleAuto();
  }

  private preloadAround(i: number) {
    for (let k = i + 1; k <= Math.min(this.rows.length - 1, i + 3); k++) {
      for (const key of [this.rows[k]?.bg, this.rows[k]?.left, this.rows[k]?.right]) {
        const rel = this.localImageRel(key);
        if (rel) { const im = new Image(); im.src = this.assetFn(rel); }
      }
    }
  }

  private scheduleAuto() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (!this.autoPlay || this.index >= this.rows.length - 1) {
      if (this.index >= this.rows.length - 1) { this.autoPlay = false; this.autoBtn.classList.remove('is-active'); }
      return;
    }
    const len = (this.rows[this.index]?.text || '').length;
    const delay = Math.max(2200, Math.min(8000, 1500 + len * 90));
    this.autoTimer = setTimeout(() => { if (this.autoPlay) this.next(); }, delay);
  }

  async load(data: any) {
    this.data = data || {};
    this.rows = Array.isArray(this.data.dialogList) ? this.data.dialogList : [];
    this.progressEl.max = String(Math.max(0, this.rows.length - 1));
    if (!this.rows.length) {
      this.textEl.textContent = '该剧本暂无台词内容。';
      this.rootEl.dataset.ready = '1';
      return;
    }
    let startIndex = 0;
    if (this.options.positionKey) {
      try { startIndex = Math.max(0, Math.min(this.rows.length - 1, Number(localStorage.getItem(this.options.positionKey)) || 0)); } catch { /* ignore */ }
    }
    this.applyBgm(this.data.bgm || 'bgm:Interior', true);
    await this.renderRow(startIndex, true);
  }

  next() {
    if (!this.rows.length) return;
    if (this.index < this.rows.length - 1) void this.renderRow(this.index + 1);
    else { this.autoPlay = false; this.autoBtn.classList.remove('is-active'); this.rootEl.dataset.ended = '1'; }
  }

  prev() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    void this.renderRow(Math.max(0, this.index - 1));
  }

  goTo(i: number) {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    void this.renderRow(i);
  }

  toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoBtn.classList.toggle('is-active', this.autoPlay);
    this.autoBtn.textContent = this.autoPlay ? '暂停自动' : '自动播放';
    if (this.autoPlay) this.scheduleAuto();
  }

  fail(error: Error) {
    this.rootEl.dataset.failed = error?.message || 'error';
  }

  getState() {
    return {
      index: this.index,
      total: this.rows.length,
      bgKey: this.state.bgKey,
      bgSrc: this.bgEl.src,
      bgLoaded: this.bgEl.complete && this.bgEl.naturalWidth > 0,
      leftSrc: this.leftImg.hidden ? '' : this.leftImg.src,
      leftLoaded: this.leftImg.hidden ? true : (this.leftImg.complete && this.leftImg.naturalWidth > 0),
      rightSrc: this.rightImg.hidden ? '' : this.rightImg.src,
      rightLoaded: this.rightImg.hidden ? true : (this.rightImg.complete && this.rightImg.naturalWidth > 0),
      speaker: this.speakerEl.textContent,
      text: this.textEl.textContent,
      voiceKey: this.currentVoiceKey,
      voiceSrc: this.voiceAudio.src,
      bgmKey: this.currentBgmKey,
      bgmSrc: this.bgmAudio.src,
      titleCard: this.titleCardEl.textContent,
    };
  }

  destroy() {
    this.destroyed = true;
    this.loadSeq++;
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    window.removeEventListener('keydown', this.keyHandler);
    this.bgmAudio.pause();
    this.voiceAudio.pause();
    this.bgmAudio.removeAttribute('src');
    this.voiceAudio.removeAttribute('src');
    this.host.replaceChildren();
  }
}
