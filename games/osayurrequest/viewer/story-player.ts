import { SpineStage, loadSpine, resolveMedia, libraryUrl } from './spine-common.ts';

interface StoryRow {
  dialogId: string;
  dialogType?: number | string;
  npcId?: string;
  npcAlias?: string;
  standPos?: number | string;
  contents?: string[];
  bgm?: string;
  scene?: string;
  voice?: string;
  voiceVol?: number;
  fx?: unknown[];
  spine?: string | string[];
  spineParams?: number[];
  se?: string;
  seLoop?: number | boolean;
  seVol?: number;
  figureAnim?: unknown[];
  figurePos?: number[];
  shake?: number | number[];
  sceneParams?: unknown[];
  video?: string;
  videoTap?: number[];
  trigger?: string;
  triggerParams?: any[];
}

interface StoryPayload {
  chapterId?: number | string;
  sectionId?: number | string;
  sectionName?: string;
  dialogList: StoryRow[];
}

interface MetaFile {
  npcs?: Record<string, { npcId: string; npcName?: string; figure?: string; isStatic?: number | boolean; defaultSkin?: string }>;
  godNames?: Record<string, string>;
  sceneNames?: string[];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function splitPlus(s: unknown): string[] {
  if (typeof s !== 'string' || !s) return [];
  return s.split('+').map(x => x.trim()).filter(Boolean);
}

export class StoryPlayer {
  host: HTMLElement;
  options: any;
  storyMeta: any;
  meta: MetaFile | null = null;
  list: StoryRow[] = [];
  idx = -1;
  token = 0;
  typing = false;
  fullText = '';
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  seEnabled = true;
  uiHidden = false;
  currentBgmKey = '';
  currentSceneKey = '';
  cgSpineKey = '';
  cgSpineTarget = '';
  cgSkins: string[] = [];
  destroyed = false;

  root: HTMLElement;
  stage: HTMLElement;
  bgImg: HTMLImageElement;
  bgFade: HTMLImageElement;
  cgHost: HTMLElement;
  figHost: HTMLElement;
  fxLayer: HTMLElement;
  video: HTMLVideoElement;
  videoAreaLayer: HTMLElement;
  toolbar: HTMLElement;
  dialogue: HTMLElement;
  nameEl: HTMLElement;
  textEl: HTMLElement;
  voiceBadge: HTMLElement;
  replayBtn: HTMLButtonElement;
  progressFill: HTMLElement;
  progressText: HTMLElement;
  optionsBox: HTMLElement;
  logPanel: HTMLElement;
  finishedBox: HTMLElement;
  autoBar: HTMLElement;

  cgStage: SpineStage;
  slotStages: Map<string, { kind: 'spine' | 'img'; stage?: SpineStage; img?: HTMLImageElement; npcId?: string }> = new Map();
  voiceAudio = new Audio();
  bgmAudio = new Audio();
  seAudio = new Audio();

  private typeTimer: ReturnType<typeof setInterval> | null = null;
  private autoTimer: ReturnType<typeof setTimeout> | null = null;
  private bgmRequest = '';
  private voiceRequest = '';
  private seStopTimer: ReturnType<typeof setTimeout> | null = null;
  private history: string[] = [];
  private jumpHops = 0;

  constructor(host: HTMLElement, options: any = {}, storyMeta: any = null) {
    this.host = host;
    this.options = options || {};
    this.storyMeta = storyMeta;
    this.root = el('div', 'osayu-story');
    this.root.dataset.osayuStoryPlayer = '1';

    this.stage = el('div', 'osayu-stage');
    this.bgImg = el('img', 'osayu-bg');
    this.bgImg.alt = '';
    this.bgFade = el('img', 'osayu-bg osayu-bg-next');
    this.bgFade.alt = '';
    this.cgHost = el('div', 'osayu-cg-host');
    this.figHost = el('div', 'osayu-fig-host');
    this.fxLayer = el('div', 'osayu-fx-layer');
    this.video = el('video', 'osayu-video');
    this.video.playsInline = true;
    this.video.setAttribute('playsinline', '');
    this.video.preload = 'auto';
    this.video.hidden = true;
    this.videoAreaLayer = el('div', 'osayu-video-areas');
    this.videoAreaLayer.hidden = true;

    this.cgStage = new SpineStage(this.cgHost, 960, 540);
    this.cgHost.style.width = '100%';
    this.cgHost.style.height = '100%';

    this.toolbar = el('div', 'osayu-toolbar');
    this.dialogue = el('div', 'osayu-dialogue');
    const nameRow = el('div', 'osayu-name-row');
    this.nameEl = el('span', 'osayu-name', '');
    this.voiceBadge = el('span', 'osayu-voice-badge', '');
    this.voiceBadge.hidden = true;
    this.replayBtn = el('button', 'osayu-mini-btn', '重播语音');
    this.replayBtn.type = 'button';
    this.replayBtn.hidden = true;
    this.replayBtn.addEventListener('click', ev => { ev.stopPropagation(); this.replayVoice(); });
    nameRow.append(this.nameEl, this.voiceBadge, this.replayBtn);
    this.textEl = el('div', 'osayu-text', '');
    this.progressFill = el('div', 'osayu-progress-fill');
    const progWrap = el('div', 'osayu-progress');
    progWrap.append(this.progressFill);
    this.dialogue.append(progWrap, nameRow, this.textEl);

    this.optionsBox = el('div', 'osayu-options');
    this.optionsBox.hidden = true;
    this.logPanel = el('div', 'osayu-log-panel');
    this.logPanel.hidden = true;
    this.finishedBox = el('div', 'osayu-finished');
    this.finishedBox.hidden = true;
    this.autoBar = el('div', 'osayu-auto-indicator');
    this.autoBar.hidden = true;
    this.progressText = el('span', 'osayu-progress-text', '0 / 0');

    this.buildToolbar();
    this.stage.append(this.bgImg, this.bgFade, this.cgHost, this.figHost, this.fxLayer, this.video, this.videoAreaLayer);
    this.root.append(this.stage, this.toolbar, this.dialogue, this.optionsBox, this.finishedBox, this.logPanel, this.autoBar);
    this.host.replaceChildren(this.root);

    this.stage.addEventListener('click', () => this.advance());
    this.dialogue.addEventListener('click', () => this.advance());
    document.addEventListener('keydown', this.onKey);
    this.loadMeta();
  }

  private onKey = (ev: KeyboardEvent) => {
    if (this.destroyed || !this.root.isConnected) return;
    if (ev.key === 'ArrowRight' || ev.key === 'Enter') {
      ev.preventDefault();
      this.advance();
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      this.prev();
    } else if (ev.key === ' ') {
      ev.preventDefault();
      this.advance();
    }
  };

  private buildToolbar() {
    const makeBtn = (label: string, title: string, cls: string, fn: (b: HTMLButtonElement) => void) => {
      const b = el('button', `osayu-tbtn ${cls}`, label);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', ev => { ev.stopPropagation(); fn(b); });
      this.toolbar.append(b);
      return b;
    };
    makeBtn('上一句', '上一句 (←)', 'osayu-btn-prev', () => this.prev());
    makeBtn('下一句', '下一句 (→ / Space)', 'osayu-btn-next', () => this.advance());
    this.progressText.style.marginLeft = '4px';
    this.toolbar.append(this.progressText);
    const spacer = el('span', 'osayu-tspacer');
    this.toolbar.append(spacer);
    makeBtn('自动:关', '自动播放切换', 'osayu-btn-auto', b => this.toggleAuto(b));
    makeBtn('快进:关', '跳过已读至下一选项/结尾', 'osayu-btn-skip', b => this.toggleSkip(b));
    makeBtn('语音:开', '语音开关', 'osayu-btn-voice', b => this.toggleVoice(b));
    makeBtn('BGM:开', '背景音乐开关', 'osayu-btn-bgm', b => this.toggleBgm(b));
    makeBtn('音效:开', '音效开关', 'osayu-btn-se', b => this.toggleSe(b));
    makeBtn('记录', '台词与跳转记录', 'osayu-btn-log', () => this.toggleLog());
    makeBtn('隐藏UI', '隐藏对话框查看画面', 'osayu-btn-hideui', b => {
      this.uiHidden = !this.uiHidden;
      this.dialogue.style.opacity = this.uiHidden ? '0' : '1';
      b.textContent = this.uiHidden ? '显示UI' : '隐藏UI';
    });
    makeBtn('重播', '从头开始本章', 'osayu-btn-restart', () => this.restart());
  }

  private async loadMeta() {
    try {
      const root = this.options.assetRoot || '/games/osayurrequest/library/';
      const res = await fetch(libraryUrl(root, 'stories/meta.json'), { cache: 'no-store' });
      if (res.ok) this.meta = await res.json();
      if (!this.destroyed && this.idx >= 0) {
        const row = this.list[this.idx];
        if (row) this.updateName(row);
      }
    } catch { /* optional */ }
  }

  async load(data: StoryPayload) {
    if (this.destroyed) return;
    this.list = Array.isArray(data?.dialogList) ? data.dialogList : [];
    if (!this.list.length) {
      this.fail(new Error('该剧情没有对话内容。'));
      return;
    }
    this.progressText.textContent = `0 / ${this.list.length}`;
    let start = 0;
    try {
      const saved = this.options.positionKey ? JSON.parse(localStorage.getItem(this.options.positionKey) || 'null') : null;
      if (saved && Number.isInteger(saved.index) && saved.index > 0 && saved.index < this.list.length) {
        if (this.list[saved.index]?.dialogId === saved.dialogId) start = saved.index;
      }
    } catch { /* ignore */ }
    await this.showRow(start);
  }

  restart() {
    this.clearAutoTimer();
    this.stopVideo();
    this.voiceAudio.pause();
    this.showRow(0).catch(e => this.fail(e));
  }

  private savePosition() {
    if (!this.options.positionKey || this.idx < 0) return;
    try {
      localStorage.setItem(this.options.positionKey, JSON.stringify({ index: this.idx, dialogId: this.list[this.idx]?.dialogId }));
    } catch { /* ignore */ }
  }

  private async showRow(index: number) {
    if (this.destroyed || index < 0 || index >= this.list.length) return;
    this.idx = index;
    this.savePosition();
    const token = ++this.token;
    this.clearAutoTimer();
    this.jumpHops = index === this.idx && this.jumpHops > 0 ? this.jumpHops : 0;

    const row = this.list[index];
    this.optionsBox.hidden = true;
    this.optionsBox.replaceChildren();
    this.videoAreaLayer.hidden = true;
    this.videoAreaLayer.replaceChildren();
    this.finishedBox.hidden = true;

    // Trigger jump
    if (row.trigger === 'jump' && row.triggerParams?.length) {
      const raw = row.triggerParams[0];
      const targetId = typeof raw === 'object' && raw ? (raw.jumpId || raw.id || raw.dialogId) : raw;
      const target = this.list.findIndex(r => r.dialogId === String(targetId));
      if (target >= 0 && this.jumpHops < 25) {
        this.jumpHops++;
        return this.showRow(target);
      }
    }

    this.progressText.textContent = `${index + 1} / ${this.list.length}`;
    this.progressFill.style.width = `${((index + 1) / this.list.length) * 100}%`;

    if (row.bgm !== undefined && row.bgm !== null && String(row.bgm) !== '') this.applyBgm(String(row.bgm));
    if (row.se) this.applySe(row);
    if (row.scene !== undefined && String(row.scene) !== '') this.applyScene(String(row.scene), token);

    await this.applyVisuals(row, token);
    if (this.destroyed || token !== this.token) return;

    this.applyFx(row);
    if (row.shake) this.playShake();

    // Voice
    this.voiceBadge.hidden = true;
    this.replayBtn.hidden = true;
    if (row.voice) {
      this.voiceBadge.textContent = 'VOICE';
      this.voiceBadge.dataset.tag = String(row.voice);
      this.voiceBadge.hidden = false;
      this.playVoice(String(row.voice), token, row.voiceVol).then(url => {
        if (!this.destroyed && token === this.token && url) this.replayBtn.hidden = false;
      }).catch(() => {});
    }

    // Text & speaker
    this.updateName(row);
    const dt = Number(row.dialogType ?? 2);
    this.root.classList.toggle('osayu-narration', dt === 1);
    this.root.classList.toggle('osayu-black-words', dt === 3);
    this.startTyping((row.contents || []).join('\n'));
    if (Number(row.dialogType ?? 2) === 2 && row.npcId && !this.cgSpineTarget) {
      this.applyFigure(row, token).catch(() => {});
    } else if (this.cgSpineTarget) {
      this.figHost.style.opacity = '0';
    } else {
      this.figHost.style.opacity = '1';
    }

    // History log (last 300 lines)
    const speaker = this.speakerName(row);
    this.history.push(`${speaker ? `${speaker}：` : ''}${(row.contents || []).join(' ')}`);
    if (this.history.length > 300) this.history.shift();

    // Triggers & video completion
    if (row.video) this.applyVideo(row, token);
    else this.stopVideo();

    if (row.trigger === 'option' && Array.isArray(row.triggerParams) && row.triggerParams.length) {
      const areaOpts = row.video && row.triggerParams.some(o => Array.isArray(o.area) && o.area.length === 4);
      if (areaOpts) this.renderVideoAreas(row, token);
      else this.renderOptions(row.triggerParams);
      this.clearAutoTimer();
    } else if (this.autoPlay) {
      this.scheduleAuto(row);
    }

    // Prefetch next row voice / spine lightly
    setTimeout(() => { if (!this.destroyed && this.token === token) this.prefetchNext(index + 1); }, 400);
  }

  private prefetchNext(nextIndex: number) {
    const n = this.list[nextIndex];
    if (!n) return;
    if (n.spine && n.spine !== this.cgSpineKey) {
      const key = Array.isArray(n.spine) ? String(n.spine[0] || '') : String(n.spine);
      if (key && key !== '[stop]') loadSpine(this.options.assetRoot, key).catch(() => {});
    }
    if (n.voice) resolveMedia(this.options.assetRoot, 'voice', String(n.voice)).catch(() => {});
    if (n.scene && !String(n.scene).startsWith('[video]')) resolveMedia(this.options.assetRoot, 'bg', String(n.scene)).catch(() => {});
  }

  private updateName(row: StoryRow) {
    const dt = Number(row.dialogType ?? 2);
    if (dt === 1 || dt === 3 || (!row.npcId && !row.npcAlias)) {
      this.nameEl.textContent = dt === 3 ? '◆' : '';
      this.nameEl.style.visibility = 'hidden';
      return;
    }
    this.nameEl.style.visibility = 'visible';
    this.nameEl.textContent = this.speakerName(row);
  }

  private speakerName(row: StoryRow): string {
    const alias = row.npcAlias ? String(row.npcAlias).trim() : '';
    if (alias) return alias.replace(/\[\$loc=[^\]]*\]/g, '');
    const id = String(row.npcId || '');
    return this.meta?.npcs?.[id]?.npcName || this.meta?.godNames?.[id] || '';
  }

  private startTyping(text: string) {
    if (this.typeTimer) clearInterval(this.typeTimer);
    this.fullText = text || '　';
    this.typing = true;
    this.textEl.textContent = '';
    this.textEl.dataset.fullText = this.fullText;
    let i = 0;
    this.typeTimer = setInterval(() => {
      if (this.destroyed) { if (this.typeTimer) clearInterval(this.typeTimer); return; }
      i = Math.min(this.fullText.length, i + 2);
      this.textEl.textContent = this.fullText.slice(0, i);
      if (i >= this.fullText.length) {
        if (this.typeTimer) clearInterval(this.typeTimer);
        this.typeTimer = null;
        this.typing = false;
      }
    }, 24);
    // First chunk immediately so tests / instant readers see content
    if (this.fullText.length < 4) {
      if (this.typeTimer) clearInterval(this.typeTimer);
      this.typeTimer = null;
      this.typing = false;
      this.textEl.textContent = this.fullText;
    }
  }

  finishTyping() {
    if (this.typeTimer) clearInterval(this.typeTimer);
    this.typeTimer = null;
    this.typing = false;
    this.textEl.textContent = this.fullText;
  }

  advance() {
    if (this.destroyed || this.idx < 0) return;
    if (this.typing) {
      this.finishTyping();
      return;
    }
    // Area-option videos require choosing an area/button (or normal option button)
    const row = this.list[this.idx];
    if (row?.trigger === 'option' && this.optionsBox.childElementCount > 0 && !this.optionsBox.hidden) {
      // Non-video option: let player click a button; clicking stage advances default first option only when skip
      return;
    }
    if (this.videoAreaLayer.childElementCount > 0 && !this.videoAreaLayer.hidden) return;
    if (this.video && !this.video.hidden && !this.video.ended) {
      // Skip video to next row
      this.stopVideo();
    }
    if (this.idx + 1 >= this.list.length) {
      this.showFinished();
      return;
    }
    this.showRow(this.idx + 1).catch(e => this.fail(e));
  }

  prev() {
    if (this.destroyed || this.idx <= 0) return;
    this.showRow(Math.max(0, this.idx - 1)).catch(e => this.fail(e));
  }

  private chooseOption(opt: any) {
    if (this.destroyed) return;
    this.clearAutoTimer();
    this.optionsBox.hidden = true;
    this.videoAreaLayer.hidden = true;
    const next = opt?.jumpId ? this.list.findIndex(r => r.dialogId === String(opt.jumpId)) : this.idx + 1;
    const target = next >= 0 ? next : this.idx + 1;
    if (target >= this.list.length) { this.showFinished(); return; }
    this.showRow(target).catch(e => this.fail(e));
  }

  private renderOptions(opts: any[]) {
    this.optionsBox.replaceChildren();
    for (const opt of opts) {
      const b = el('button', 'osayu-option-btn', String(opt?.label || '选项'));
      b.type = 'button';
      b.dataset.optionLabel = String(opt?.label || '');
      b.addEventListener('click', ev => { ev.stopPropagation(); this.chooseOption(opt); });
      this.optionsBox.append(b);
    }
    this.optionsBox.hidden = false;
  }

  private renderVideoAreas(row: StoryRow, _token: number) {
    this.videoAreaLayer.replaceChildren();
    const opts = (row.triggerParams || []).filter(o => Array.isArray(o.area) && o.area.length === 4);
    if (!opts.length) return;
    this.videoAreaLayer.hidden = false;
    const updateBoxes = () => {
      if (this.videoAreaLayer.hidden) return;
      const vw = this.video.videoWidth || (row.video && row.video.endsWith('_alpha') ? 1920 : 1080);
      const ph = this.video.videoHeight || 1920;
      const dispW = this.video.clientWidth || this.stage.clientWidth || 960;
      const dispH = this.video.clientHeight || this.stage.clientHeight || 540;
      // object-fit: contain scale & offset
      const s = Math.min(dispW / vw, dispH / ph);
      const drawnW = vw * s, drawnH = ph * s;
      const ox = (dispW - drawnW) / 2, oy = (dispH - drawnH) / 2;
      opts.forEach((o, i) => {
        let box = this.videoAreaLayer.children[i] as HTMLButtonElement | undefined;
        if (!box) {
          box = el('button', 'osayu-video-area');
          box.type = 'button';
          box.addEventListener('click', ev => { ev.stopPropagation(); this.chooseOption(o); });
          this.videoAreaLayer.append(box);
        }
        const [ax, ay, aw, ah] = o.area;
        box.style.left = `${ox + ax * s}px`;
        box.style.top = `${oy + ay * s}px`;
        box.style.width = `${aw * s}px`;
        box.style.height = `${ah * s}px`;
        box.textContent = String(o.label || '');
        box.title = String(o.label || '');
      });
    };
    requestAnimationFrame(updateBoxes);
    setTimeout(updateBoxes, 500);
    if (this.videoAreaLayer.childElementCount !== opts.length) updateBoxes();
  }

  private async applyVisuals(row: StoryRow, token: number) {
    if (!row.spine) return;
    const sp = row.spine;
    const first = Array.isArray(sp) ? String(sp[0] || '') : String(sp);
    if (!first || first === '[stop]') {
      this.cgSpineTarget = '';
      this.cgSpineKey = '';
      this.cgStage.clearModel();
      this.cgStage.app.render();
      return;
    }
    this.cgSpineTarget = first;
    this.figHost.style.opacity = '0';
    const anims = Array.isArray(sp) ? splitPlus(sp[1]) : [];
    const loop = Array.isArray(sp) ? (sp[2] === undefined || sp[2] === null || sp[2] === '' || Number(sp[2]) === 1) : true;
    const skins = Array.isArray(sp) ? splitPlus(sp[3]) : [];
    const p = row.spineParams || [];
    const scale = Number(p[2]) > 0 ? Number(p[2]) : 0.5;
    const dx = Number(p[0]) || 0;
    const dy = Number(p[1]) || 0;
    const fit = { mode: 'spine-cg' as const, nativeScale: scale, dx, dy };
    try {
      const entry = await loadSpine(this.options.assetRoot, first);
      if (this.destroyed || token !== this.token) return;
      const validAnims = anims.filter(a => entry.animations.includes(a));
      if (this.cgSpineKey !== first || !this.cgStage.sp) {
        this.cgSpineKey = first;
        this.cgSkins = skins;
        this.cgStage.setModel(entry, { anims: validAnims.length ? validAnims : undefined, loop, skins, fit });
      } else {
        this.cgStage.setSkin(skins);
        this.cgSkins = skins;
        const fallbackAnims = entry.defaultAnimation ? [entry.defaultAnimation] : [];
        this.cgStage.playLayers(validAnims.length ? validAnims : fallbackAnims, loop);
        this.cgStage.fit(fit);
      }
    } catch (e) {
      console.warn('[osayu-story] CG Spine 加载失败', first, e);
    }
  }

  private async applyFigure(row: StoryRow, token: number) {
    const npcId = String(row.npcId || '');
    const info = this.meta?.npcs?.[npcId];
    if (!info || !info.figure) return;
    // When a CG Spine is on screen, skip NPC portrait layer to avoid clutter
    if (this.cgSpineTarget || this.cgSpineKey) { this.figHost.style.opacity = '0'; return; }
    this.figHost.style.opacity = '1';
    const slot = String(Number(row.standPos || 0));
    const existing = this.slotStages.get(slot);
    if (existing && existing.npcId === npcId) {
      if (existing.kind === 'spine' && existing.stage) {
        this.playFigureAnim(existing.stage, row, info.defaultSkin);
      }
      this.highlightSlots(slot);
      return;
    }
    if (existing) {
      if (existing.kind === 'spine' && existing.stage) {
        existing.stage.destroy();
        existing.stage.container.remove();
      } else if (existing.img) existing.img.remove();
      this.slotStages.delete(slot);
    }
    const holder = el('div', `osayu-fig-slot osayu-fig-pos-${slot}`);
    this.figHost.append(holder);
    const rec: { kind: 'spine' | 'img'; stage?: SpineStage; img?: HTMLImageElement; npcId?: string } = { kind: 'img', npcId };
    this.slotStages.set(slot, rec);
    if (Number(info.isStatic) === 1) {
      const img = el('img', 'osayu-fig-img');
      img.alt = info.npcName || npcId;
      rec.kind = 'img';
      rec.img = img;
      holder.append(img);
      resolveMedia(this.options.assetRoot, 'figure', info.figure).then(r => {
        if (!this.destroyed && token === this.token) img.src = r.absUrl;
      }).catch(() => {});
    } else {
      const stageHost = el('div', 'osayu-fig-spine-host');
      holder.append(stageHost);
      try {
        const entry = await loadSpine(this.options.assetRoot, info.figure);
        if (this.destroyed || token !== this.token || !holder.isConnected) return;
        const st = new SpineStage(stageHost, 360, 720);
        rec.kind = 'spine';
        rec.stage = st;
        st.setModel(entry, { anims: entry.defaultAnimation ? [entry.defaultAnimation] : undefined, loop: true, skin: info.defaultSkin, fit: { mode: 'portrait' } });
        this.playFigureAnim(st, row, info.defaultSkin);
      } catch { holder.remove(); }
    }
    this.highlightSlots(slot);
  }

  private playFigureAnim(st: SpineStage, row: StoryRow, defaultSkin?: string) {
    const fa = row.figureAnim;
    const anims = splitPlus(fa?.[0]).filter(a => st.entry?.animations.includes(a));
    const skins = splitPlus(fa?.[2] || defaultSkin || '');
    if (skins.length) st.setSkin(skins);
    if (anims.length) st.playLayers(anims, Number(fa?.[1]) === 1);
    const fp = row.figurePos;
    if (fp) st.fit({ mode: 'portrait', scaleMult: Math.min(1.6, Math.max(0.5, Number(fp[2]) || 1) / 1.35), dxRatio: (Number(fp[0]) || 0) / 1800, dyRatio: (Number(fp[1]) || 0) / 2400 });
  }

  private highlightSlots(activeSlot: string) {
    this.slotStages.forEach((rec, slot) => {
      const target = rec.stage ? rec.stage.container.parentElement : rec.img;
      if (target) (target as HTMLElement).style.opacity = slot === activeSlot ? '1' : '0.62';
    });
  }

  private applyScene(scene: string, token: number) {
    if (scene.startsWith('[video]')) {
      const stem = scene.slice(7).trim();
      if (stem) {
        resolveMedia(this.options.assetRoot, 'bg', `video:${stem}`).then(r => {
          if (!this.destroyed && token === this.token) this.setBgUrl(r.absUrl, `video:${stem}`);
        }).catch(() => {});
      }
      return;
    }
    resolveMedia(this.options.assetRoot, 'bg', scene).then(r => {
      if (!this.destroyed && token === this.token) this.setBgUrl(r.absUrl, scene);
    }).catch(() => {});
  }

  private setBgUrl(url: string, key: string) {
    if (this.currentSceneKey === key) return;
    this.currentSceneKey = key;
    this.bgFade.src = url;
    this.bgFade.style.zIndex = '2';
    this.bgFade.style.opacity = '1';
    setTimeout(() => {
      if (this.destroyed || this.currentSceneKey !== key) return;
      this.bgImg.src = url;
      this.bgImg.style.zIndex = '1';
      this.bgFade.style.opacity = '0';
    }, 350);
  }

  private applyBgm(key: string) {
    if (key === 'stop' || key === '-1') {
      this.currentBgmKey = '';
      this.bgmAudio.pause();
      return;
    }
    if (this.currentBgmKey === key) return;
    this.currentBgmKey = key;
    this.bgmRequest = key;
    resolveMedia(this.options.assetRoot, 'bgm', key.replace(/^mp3\//, '')).then(r => {
      if (this.destroyed || this.bgmRequest !== key) return;
      this.bgmAudio.pause();
      this.bgmAudio.src = r.absUrl;
      this.bgmAudio.loop = true;
      this.bgmAudio.volume = 0.45;
      if (this.bgmEnabled) this.bgmAudio.play().catch(() => {});
    }).catch(() => {});
  }

  private applySe(row: StoryRow) {
    if (!row.se || !this.seEnabled) return;
    resolveMedia(this.options.assetRoot, 'se', String(row.se)).then(r => {
      if (this.destroyed) return;
      this.seAudio.pause();
      this.seAudio.src = r.absUrl;
      this.seAudio.loop = Boolean(Number(row.seLoop));
      this.seAudio.volume = row.seVol ? Math.min(1, row.seVol > 1 ? row.seVol / 100 : row.seVol) : 0.7;
      this.seAudio.play().catch(() => {});
      if (this.seStopTimer) clearTimeout(this.seStopTimer);
      if (this.seAudio.loop) this.seStopTimer = setTimeout(() => this.seAudio.pause(), 15000);
    }).catch(() => {});
  }

  private async playVoice(key: string, token: number, vol?: number): Promise<string> {
    this.voiceRequest = key;
    const r = await resolveMedia(this.options.assetRoot, 'voice', key);
    if (this.destroyed || token !== this.token || this.voiceRequest !== key) return '';
    this.voiceAudio.pause();
    this.voiceAudio.src = r.absUrl;
    this.voiceAudio.loop = false;
    this.voiceAudio.volume = vol ? Math.min(1, vol > 1 ? vol / 100 : vol) : 1;
    if (this.voiceEnabled) this.voiceAudio.play().catch(() => {});
    this.replayBtn.dataset.voiceSrc = r.absUrl;
    return r.absUrl;
  }

  private replayVoice() {
    const src = this.replayBtn.dataset.voiceSrc || this.voiceAudio.src;
    if (!src) return;
    this.voiceAudio.pause();
    this.voiceAudio.src = src;
    if (this.voiceEnabled) this.voiceAudio.play().catch(() => {});
  }

  private applyVideo(row: StoryRow, token: number) {
    const name = String(row.video);
    resolveMedia(this.options.assetRoot, 'video', `story:${name}`).then(r => {
      if (this.destroyed || token !== this.token) return;
      if (this.video.getAttribute('src') !== r.absUrl) {
        this.video.src = r.absUrl;
        this.video.load();
      }
      this.video.hidden = false;
      const t0 = row.videoTap?.[0];
      if (typeof t0 === 'number' && t0 > 0) {
        const onMeta = () => { this.video.currentTime = t0; this.video.removeEventListener('loadedmetadata', onMeta); };
        this.video.addEventListener('loadedmetadata', onMeta);
      }
      this.video.play().catch(() => {
        // Autoplay blocked (e.g. no gesture yet): show tap-to-play hint
        this.video.controls = true;
      });
    }).catch(() => {});

    const areaMode = row.trigger === 'option' && (row.triggerParams || []).some(o => Array.isArray(o.area));
    const onEnded = () => {
      this.video.removeEventListener('ended', onEnded);
      if (this.destroyed || token !== this.token) return;
      if (areaMode) {
        const tLoop = row.videoTap?.[1];
        if (typeof tLoop === 'number' && tLoop >= 0) {
          this.video.currentTime = typeof row.videoTap?.[0] === 'number' ? row.videoTap[0] : 0;
          this.video.play().catch(() => {});
        } else {
          this.video.controls = true; // stay on last frame for user to choose
        }
      } else {
        this.advance();
      }
    };
    this.video.addEventListener('ended', onEnded);
  }

  private stopVideo() {
    if (!this.video.hidden) {
      try { this.video.pause(); } catch { /* ignore */ }
      this.video.hidden = true;
      this.video.controls = false;
      this.videoAreaLayer.hidden = true;
    }
  }

  private applyFx(row: StoryRow) {
    if (!Array.isArray(row.fx) || !row.fx.length) return;
    const color = String(row.fx[0] || 'black');
    let bgColor = color;
    if (color === 'black') bgColor = '#000';
    else if (color === '白') bgColor = '#fff';
    this.fxLayer.style.background = bgColor;
    this.fxLayer.style.animation = 'none';
    void this.fxLayer.offsetWidth;
    this.fxLayer.style.animation = 'osayuFxFade 1.1s ease-out forwards';
  }

  private playShake() {
    this.stage.classList.remove('osayu-shaking');
    void this.stage.offsetWidth;
    this.stage.classList.add('osayu-shaking');
    setTimeout(() => this.stage.classList.remove('osayu-shaking'), 600);
  }

  private clearAutoTimer() {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = null;
    this.autoBar.hidden = true;
  }

  private scheduleAuto(_row: StoryRow) {
    this.clearAutoTimer();
    this.autoBar.hidden = false;
    this.autoBar.textContent = '自动播放中…';
    const ms = Math.min(9000, Math.max(2800, this.fullText.length * 110 + 1500));
    this.autoTimer = setTimeout(() => {
      if (!this.autoPlay || this.destroyed) return;
      if (this.typing) this.finishTyping();
      this.advance();
    }, ms);
  }

  private toggleAuto(b: HTMLButtonElement) {
    this.autoPlay = !this.autoPlay;
    b.textContent = this.autoPlay ? '自动:开' : '自动:关';
    b.classList.toggle('active', this.autoPlay);
    this.clearAutoTimer();
    const cur = this.list[this.idx];
    if (this.autoPlay && cur) this.scheduleAuto(cur);
  }

  private toggleSkip(b: HTMLButtonElement) {
    // Fast-skip through 80 lines without stopping at normal rows, stopping at option or end
    if (this.idx < 0) return;
    b.textContent = '快进中…';
    let cur = this.idx;
    for (let i = 0; i < 120; i++) {
      cur++;
      const r = this.list[cur];
      if (!r || r.trigger === 'option') { cur = Math.max(this.idx, cur); break; }
    }
    const target = Math.min(this.list.length - 1, cur);
    this.showRow(target).then(() => { b.textContent = '快进:关'; }).catch(e => this.fail(e));
  }

  private toggleVoice(b: HTMLButtonElement) {
    this.voiceEnabled = !this.voiceEnabled;
    b.textContent = this.voiceEnabled ? '语音:开' : '语音:关';
    if (!this.voiceEnabled) this.voiceAudio.pause();
  }

  private toggleBgm(b: HTMLButtonElement) {
    this.bgmEnabled = !this.bgmEnabled;
    b.textContent = this.bgmEnabled ? 'BGM:开' : 'BGM:关';
    if (!this.bgmEnabled) this.bgmAudio.pause();
    else if (this.currentBgmKey) {
      if (this.bgmAudio.src) this.bgmAudio.play().catch(() => {});
      else this.applyBgm(this.currentBgmKey);
    }
  }

  private toggleSe(b: HTMLButtonElement) {
    this.seEnabled = !this.seEnabled;
    b.textContent = this.seEnabled ? '音效:开' : '音效:关';
    if (!this.seEnabled) this.seAudio.pause();
  }

  private toggleLog() {
    if (!this.logPanel.hidden) { this.logPanel.hidden = true; return; }
    this.logPanel.replaceChildren();
    const head = el('div', 'osayu-log-head', '台词记录（最近 300 句）');
    const close = el('button', 'osayu-tbtn', '关闭');
    close.type = 'button';
    close.addEventListener('click', () => { this.logPanel.hidden = true; });
    head.append(close);
    this.logPanel.append(head);
    const body = el('div', 'osayu-log-body');
    for (const line of [...this.history].reverse()) {
      const p = el('p', 'osayu-log-line', line);
      body.append(p);
    }
    this.logPanel.append(body);
    this.logPanel.hidden = false;
  }

  private showFinished() {
    this.clearAutoTimer();
    this.voiceAudio.pause();
    this.finishedBox.replaceChildren();
    const card = el('div', 'osayu-finished-card');
    card.append(el('div', 'osayu-finished-title', '本章播放完毕'));
    const again = el('button', 'osayu-tbtn', '从头重播');
    again.type = 'button';
    again.addEventListener('click', ev => { ev.stopPropagation(); this.restart(); });
    card.append(again);
    this.finishedBox.append(card);
    this.finishedBox.hidden = false;
    this.optionsBox.hidden = true;
  }

  fail(error: Error) {
    if (this.destroyed) return;
    const box = el('div', 'osayu-story-error', error?.message || String(error));
    box.setAttribute('role', 'alert');
    this.root.prepend(box);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.token++;
    this.clearAutoTimer();
    if (this.typeTimer) clearInterval(this.typeTimer);
    if (this.seStopTimer) clearTimeout(this.seStopTimer);
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.seAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.seAudio.removeAttribute('src');
    try { this.video.pause(); this.video.removeAttribute('src'); } catch { /* ignore */ }
    try { this.cgStage.destroy(); } catch { /* ignore */ }
    for (const rec of this.slotStages.values()) { try { rec.stage?.destroy(); } catch { /* ignore */ } }
    this.slotStages.clear();
    document.removeEventListener('keydown', this.onKey);
    this.root.remove();
  }
}
