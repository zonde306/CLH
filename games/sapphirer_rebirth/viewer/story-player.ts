import { StoryControls } from '../../../app/viewer/story-controls.ts';

interface ActorDoc { n: string; p: string; f: string[]; x: number; y: number }
type SlotEntry = [number, number, number] | null;
interface StoryNode {
  id: string;
  s: string;
  t: string;
  m: 'say' | 'narration';
  v: number;
  bg: number;
  bgm: number;
  slots: SlotEntry[];
  sp: number;
  shake?: number;
  next: number[];
  c?: string[];
}
interface StoryDocData {
  id: string;
  title: string;
  name?: string;
  language?: string;
  tags?: string[];
  bgs: string[];
  voices: string[];
  actors: ActorDoc[];
  nodes: StoryNode[];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const mediaPromises = new Map<string, Promise<{ file: string }>>();

export function makeMediaResolver(assetRoot: string) {
  const apiBase = assetRoot.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string): Promise<{ file: string }> => {
    const key = `${kind}|${u}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`;
    const p = fetch(url, { cache: 'default' })
      .then(async res => {
        const body = await res.json();
        if (!res.ok || !body.file) throw new Error(body.error || `HTTP ${res.status}`);
        return body as { file: string };
      })
      .catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, p);
    return p;
  };
}

// 5 slots (LeftSide / Left / Mid / Right / RightSide) kept inside the 1280px stage.
const SLOT_CENTERS = [200, 420, 640, 860, 1080];

interface ActorSlotView {
  root: HTMLDivElement;
  body: HTMLDivElement;
  img: HTMLImageElement;
  face: HTMLImageElement;
  key: string;
}

export class SapphirerStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  asset: (file: string) => string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;

  stageOuter: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  actorsLayer: HTMLDivElement;
  slotViews: ActorSlotView[];
  shakeTarget: HTMLDivElement;

  topbar: HTMLDivElement;
  counter: HTMLSpanElement;
  titleBadge: HTMLSpanElement;
  voiceBadge: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  backlogButton: HTMLButtonElement;

  dialogueBox: HTMLDivElement;
  speakerEl: HTMLDivElement;
  textEl: HTMLDivElement;
  hintEl: HTMLSpanElement;
  choicesBox: HTMLDivElement;

  backlogOverlay: HTMLDivElement;
  backlogList: HTMLDivElement;
  endOverlay: HTMLDivElement;

  positionEl: HTMLSpanElement;
  controls: StoryControls;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;

  data: StoryDocData | null = null;
  nodes: StoryNode[] = [];
  pos = 0;
  history: number[] = [];
  currentBg = -1;
  currentBgm = -1;
  voiceEnabled = true;
  bgmEnabled = true;
  autoPlay = false;
  typing = false;
  fullText = '';
  typeTimer: ReturnType<typeof setInterval> | null = null;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  voiceSeq = 0;
  bgmSeq = 0;
  private resizeObs: ResizeObserver | null = null;
  backlog: Array<{ s: string; t: string }> = [];
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options || {};
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.resolveMedia = makeMediaResolver(options.assetRoot || 'library/');
    host.classList.add('sapp-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'サファイアスフィアR 剧情，点击画面或按空格继续');

    this.stageOuter = el('div', 'sapp-stage-outer');
    this.shakeTarget = el('div', 'sapp-stage-shake');
    this.stage = el('div', 'sapp-stage');
    this.bgImg = el('img', 'sapp-bg');
    this.bgImg.alt = '';
    this.bgImg.hidden = true;
    this.actorsLayer = el('div', 'sapp-actors');
    this.slotViews = SLOT_CENTERS.map((_cx, i) => {
      const root = el('div', 'sapp-slot');
      root.dataset.slot = String(i);
      root.hidden = true;
      const body = el('div', 'sapp-actor-body');
      const img = el('img', 'sapp-actor-img');
      img.alt = '';
      const face = el('img', 'sapp-face-img');
      face.alt = '';
      face.hidden = true;
      body.append(img, face);
      root.append(body);
      this.actorsLayer.append(root);
      return { root, body, img, face, key: '' };
    });

    this.dialogueBox = el('div', 'sapp-dialogue');
    this.speakerEl = el('div', 'sapp-speaker');
    this.textEl = el('div', 'sapp-text');
    this.hintEl = el('span', 'sapp-hint', '▼ 点击继续');
    this.choicesBox = el('div', 'sapp-choices');
    this.choicesBox.hidden = true;
    this.dialogueBox.append(this.speakerEl, this.textEl, this.hintEl);

    this.stage.append(this.bgImg, this.actorsLayer, this.dialogueBox, this.choicesBox);
    this.shakeTarget.append(this.stage);
    this.stageOuter.append(this.shakeTarget);

    this.endOverlay = el('div', 'sapp-end-overlay');
    this.endOverlay.hidden = true;
    const endBtn = el('button', 'secondary-button sapp-replay-btn', '重新播放');
    endBtn.type = 'button';
    endBtn.addEventListener('click', e => { e.stopPropagation(); this.restart(); }, { signal: this.events.signal });
    this.endOverlay.append(el('div', 'sapp-end-label', '本段剧情已播放完毕'), endBtn);
    this.stage.append(this.endOverlay);

    this.topbar = el('div', 'sapp-topbar');
    this.counter = el('span', 'sapp-counter', '0 / 0');
    this.titleBadge = el('span', 'sapp-title-badge');
    this.voiceBadge = el('button', 'sapp-voice-badge', '');
    this.voiceBadge.type = 'button';
    this.voiceBadge.hidden = true;
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.replayVoice(); }, { signal: this.events.signal });

    const mkBtn = (cls: string, label: string, fn: () => void) => {
      const b = el('button', `sapp-tool-btn ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(); }, { signal: this.events.signal });
      return b;
    };
    this.backlogButton = mkBtn('sapp-open-backlog', '记录', () => this.toggleBacklog());
    this.autoButton = mkBtn('sapp-toggle-auto', '自动', () => this.toggleAuto());
    this.voiceButton = mkBtn('sapp-toggle-voice', '语音:开', () => this.toggleVoice());
    this.bgmButton = mkBtn('sapp-toggle-bgm', 'BGM:开', () => this.toggleBgm());
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.topbar.append(this.counter, this.titleBadge, this.voiceBadge, this.backlogButton, this.autoButton, this.voiceButton, this.bgmButton);
    this.stageOuter.append(this.topbar);

    this.backlogOverlay = el('div', 'sapp-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const blBox = el('div', 'sapp-backlog-box');
    const blHead = el('div', 'sapp-backlog-head');
    const blClose = el('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', e => { e.stopPropagation(); this.toggleBacklog(false); }, { signal: this.events.signal });
    blHead.append(el('span', '', '剧情记录'), blClose);
    this.backlogList = el('div', 'sapp-backlog-list');
    blBox.append(blHead, this.backlogList);
    this.backlogOverlay.append(blBox);
    this.backlogOverlay.addEventListener('click', e => { if (e.target === this.backlogOverlay) this.toggleBacklog(false); }, { signal: this.events.signal });

    host.append(this.stageOuter, this.backlogOverlay);

    this.positionEl = el('span', 'sapp-position');
    this.controls = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { className: 'sapp-controls', position: this.positionEl, onError: err => this.options.onError?.(err) });
    host.append(this.controls.element);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.24;

    this.stageOuter.addEventListener('click', e => {
      if ((e.target as HTMLElement | null)?.closest('button, select')) return;
      this.onStageTap();
    }, { signal: this.events.signal });

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      if (this.host.closest('dialog')?.open === false) return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        if ((e.target as HTMLElement | null)?.tagName === 'SELECT') return;
        e.preventDefault();
        this.onStageTap();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.previous();
      }
    }, { signal: this.events.signal });

    this.voiceAudio.addEventListener('ended', () => {
      if (this.autoPlay) this.scheduleAuto(700);
    }, { signal: this.events.signal });

    this.resizeStage();
    this.resizeObs = new ResizeObserver(() => this.resizeStage());
    this.resizeObs.observe(this.stageOuter);
    this.events.signal.addEventListener('abort', () => this.voiceAudio.pause());
  }

  private resizeStage() {
    const rect = this.stageOuter.getBoundingClientRect();
    const w = rect.width || 960;
    const s = w / 1280;
    this.stage.style.transform = `scale(${s})`;
  }

  async load(data: StoryDocData) {
    this.data = data;
    this.nodes = Array.isArray(data.nodes) ? data.nodes : [];
    this.titleBadge.textContent = String(data.title || data.name || '').slice(0, 28);
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = false;
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(String(this.options.positionKey || '')) || '0');
      if (Number.isInteger(saved) && saved > 0 && saved < this.nodes.length) start = saved;
    } catch { /* ignore */ }
    this.renderNode(start, false);
  }

  private renderNode(index: number, recordHistory = true) {
    if (this.destroyed || !this.nodes.length) return;
    if (index < 0 || index >= this.nodes.length) {
      this.showEnd();
      return;
    }
    this.clearAutoTimer();
    if (recordHistory) this.history.push(this.pos);
    this.pos = index;
    try { localStorage.setItem(String(this.options.positionKey || ''), String(index)); } catch { /* ignore */ }

    const node = this.nodes[index];
    this.endOverlay.hidden = true;
    this.counter.textContent = `${index + 1} / ${this.nodes.length}`;
    this.positionEl.textContent = `${index + 1} / ${this.nodes.length}`;

    // Background
    if (node.bg >= 0 && node.bg !== this.currentBg && this.data?.bgs[node.bg]) {
      this.currentBg = node.bg;
      const bgFile = this.data.bgs[node.bg];
      this.resolveMedia('bg', bgFile).then(res => {
        if (this.destroyed || this.currentBg !== node.bg) return;
        this.bgImg.src = this.asset(res.file);
        this.bgImg.hidden = false;
      }).catch(() => {});
    }

    // BGM
    if (node.bgm >= 0 && node.bgm !== this.currentBgm) {
      this.currentBgm = node.bgm;
      this.playBgm(node.bgm);
    }

    // Slots & faces
    for (let i = 0; i < 5; i++) {
      this.applySlot(i, node.slots[i] || null, node.sp === i, node.s);
    }

    if (node.shake) this.triggerShake();

    // Speaker & text
    this.speakerEl.textContent = node.s || '旁白';
    this.speakerEl.classList.toggle('is-narration', !node.s);
    this.fullText = node.t || '';
    this.backlog.push({ s: node.s || '旁白', t: this.fullText });
    this.startTypewriter(this.fullText);
    this.renderChoices(node);

    // Voice
    if (node.v >= 0 && this.data?.voices[node.v]) {
      this.playVoice(this.data.voices[node.v], index);
    } else {
      this.voiceSeq++;
      this.voiceAudio.pause();
      this.voiceBadge.hidden = true;
      this.voiceBadge.removeAttribute('data-tag');
      this.voiceBadge.dataset.tag = '';
      if (this.autoPlay) this.scheduleAuto();
    }
  }

  private applySlot(i: number, entry: SlotEntry, speaking: boolean, _speakerName: string) {
    const view = this.slotViews[i];
    if (!entry || !this.data) {
      view.root.hidden = true;
      view.key = '';
      return;
    }
    const [actorIdx, faceIdx, flip] = entry;
    const actor = this.data.actors[actorIdx];
    if (!actor || !actor.p) { view.root.hidden = true; view.key = ''; return; }
    const faceFile = faceIdx >= 0 ? (actor.f[faceIdx] || '') : '';
    view.root.hidden = false;
    view.root.classList.toggle('is-dim', !speaking && this.pos >= 0);
    view.root.style.zIndex = String(speaking ? 6 : 4);
    view.body.style.transform = flip ? 'scaleX(-1)' : 'scaleX(1)';

    const key = `${actorIdx}|${faceFile}|${flip}`;
    if (view.key === key && view.root.dataset.ready === '1') return;
    view.key = key;
    view.root.dataset.ready = '0';

    const placeFace = () => {
      if (!faceFile || view.key !== key) return;
      if (view.img.naturalHeight <= 0 || view.face.naturalWidth <= 0) return;
      const k = 720 / view.img.naturalHeight;
      view.face.style.left = `${(actor.x || 0) * k}px`;
      view.face.style.top = `${(actor.y || 0) * k}px`;
      view.face.style.width = `${view.face.naturalWidth * k}px`;
      view.face.style.height = `${view.face.naturalHeight * k}px`;
      view.face.hidden = false;
    };

    this.resolveMedia('portrait', actor.p).then(res => {
      if (this.destroyed || view.key !== key) return;
      const url = this.asset(res.file);
      if (view.img.dataset.src !== url) {
        view.img.src = url;
        view.img.dataset.src = url;
      }
      const layout = () => {
        if (view.key !== key || view.img.naturalWidth <= 0) return;
        const pw = (view.img.naturalWidth * 720) / view.img.naturalHeight;
        view.root.style.width = `${pw}px`;
        view.root.style.left = `${SLOT_CENTERS[i] - pw / 2}px`;
        view.root.style.top = '0px';
        placeFace();
      };
      if (view.img.complete && view.img.naturalWidth > 0) layout();
      else view.img.onload = layout;
      view.root.dataset.ready = '1';
    }).catch(() => { view.root.hidden = true; });

    if (faceFile) {
      this.resolveMedia('face', faceFile).then(res => {
        if (this.destroyed || view.key !== key) return;
        const url = this.asset(res.file);
        view.face.onload = placeFace;
        if (view.face.src !== url) view.face.src = url;
        placeFace();
      }).catch(() => { view.face.hidden = true; });
    } else {
      view.face.hidden = true;
    }
  }

  private startTypewriter(text: string) {
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typing = true;
    this.textEl.textContent = '';
    this.hintEl.style.opacity = '0.25';
    if (!text) { this.finishTypewriter(); return; }
    let idx = 0;
    const step = Math.max(1, Math.round(text.length / 90));
    this.typeTimer = setInterval(() => {
      idx = Math.min(text.length, idx + step);
      this.textEl.textContent = text.slice(0, idx);
      if (idx >= text.length) this.finishTypewriter();
    }, 20);
  }

  private finishTypewriter() {
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typing = false;
    this.textEl.textContent = this.fullText;
    this.hintEl.style.opacity = '1';
    if (this.autoPlay) this.scheduleAuto();
  }

  private onStageTap() {
    if (this.typing) { this.finishTypewriter(); return; }
    if (!this.choicesBox.hidden) return;
    this.next();
  }

  private nextIndex(): number {
    const node = this.nodes[this.pos];
    if (node?.next?.length === 1) return node.next[0];
    return this.pos + 1;
  }

  next() {
    if (!this.nodes.length) return;
    if (this.typing) { this.finishTypewriter(); return; }
    this.renderNode(this.nextIndex(), true);
  }

  previous() {
    if (!this.history.length) { this.renderNode(Math.max(0, this.pos - 1), false); return; }
    const prev = this.history.pop()!;
    this.renderNode(prev, false);
  }

  restart() {
    this.history = [];
    this.currentBg = -1;
    this.currentBgm = -1;
    this.bgmAudio.pause();
    this.renderNode(0, false);
  }

  private renderChoices(node: StoryNode) {
    this.choicesBox.replaceChildren();
    if (node.c && node.c.length > 1 && node.next.length === node.c.length) {
      node.c.forEach((label, idx) => {
        const b = el('button', 'sapp-choice-btn', label);
        b.type = 'button';
        b.addEventListener('click', e => {
          e.stopPropagation();
          if (this.typing) this.finishTypewriter();
          this.renderNode(node.next[idx], true);
        }, { signal: this.events.signal });
        this.choicesBox.append(b);
      });
      this.choicesBox.hidden = false;
    } else {
      this.choicesBox.hidden = true;
    }
  }

  private playVoice(cpath: string, _nodeIndex: number) {
    const seq = ++this.voiceSeq;
    this.voiceBadge.hidden = false;
    this.voiceBadge.dataset.tag = cpath;
    this.voiceBadge.textContent = `♪ ${cpath.split('/').pop() || 'voice'}`;
    this.voiceAudio.pause();
    if (!this.voiceEnabled) { if (this.autoPlay) this.scheduleAuto(); return; }
    this.resolveMedia('voice', cpath).then(res => {
      if (this.destroyed || seq !== this.voiceSeq) return;
      this.voiceAudio.src = this.asset(res.file);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {
        if (this.autoPlay && seq === this.voiceSeq) this.scheduleAuto();
      });
    }).catch(() => {
      this.voiceBadge.textContent = '♪ 语音缺失';
      if (this.autoPlay && seq === this.voiceSeq) this.scheduleAuto();
    });
  }

  private replayVoice() {
    const node = this.nodes[this.pos];
    if (!node || node.v < 0 || !this.data) return;
    this.playVoice(this.data.voices[node.v], this.pos);
  }

  private playBgm(bgmIdx: number) {
    const seq = ++this.bgmSeq;
    if (!this.bgmEnabled) { this.bgmAudio.pause(); return; }
    this.resolveMedia('bgm', String(bgmIdx)).then(res => {
      if (this.destroyed || seq !== this.bgmSeq) return;
      const url = this.asset(res.file);
      if (this.bgmAudio.dataset.url !== url) {
        this.bgmAudio.src = url;
        this.bgmAudio.dataset.url = url;
      }
      this.bgmAudio.play().catch(() => {});
    }).catch(() => {});
  }

  private triggerShake() {
    this.shakeTarget.classList.remove('sapp-shaking');
    void this.shakeTarget.offsetWidth;
    this.shakeTarget.classList.add('sapp-shaking');
  }

  private showEnd() {
    this.endOverlay.hidden = false;
    this.voiceAudio.pause();
    this.clearAutoTimer();
  }

  private clearAutoTimer() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private scheduleAuto(delayMs?: number) {
    this.clearAutoTimer();
    const len = this.fullText.length;
    const base = Math.min(7000, Math.max(1800, len * 95));
    this.autoTimer = setTimeout(() => {
      if (this.destroyed || !this.autoPlay || this.typing) return;
      if (!this.voiceAudio.paused && delayMs === undefined) { this.scheduleAuto(600); return; }
      this.next();
    }, delayMs ?? base);
  }

  toggleBacklog(force?: boolean) {
    const show = force === undefined ? this.backlogOverlay.hidden : force;
    if (show) {
      this.backlogList.replaceChildren();
      for (const item of this.backlog) {
        const row = el('div', 'sapp-backlog-row');
        row.append(el('strong', 'sapp-backlog-speaker', item.s), el('div', 'sapp-backlog-text', item.t));
        this.backlogList.append(row);
      }
      this.backlogOverlay.hidden = false;
      this.backlogList.scrollTop = this.backlogList.scrollHeight;
    } else {
      this.backlogOverlay.hidden = true;
    }
  }

  toggleAuto(force?: boolean) {
    this.autoPlay = force === undefined ? !this.autoPlay : force;
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.autoButton.classList.toggle('is-on', this.autoPlay);
    this.autoButton.textContent = this.autoPlay ? '自动中' : '自动';
    if (!this.autoPlay) this.clearAutoTimer();
    else if (!this.typing) this.scheduleAuto();
  }

  toggleVoice() {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = this.voiceEnabled ? '语音:开' : '语音:关';
    this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
    if (!this.voiceEnabled) this.voiceAudio.pause();
  }

  toggleBgm() {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = this.bgmEnabled ? 'BGM:开' : 'BGM:关';
    this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
    if (!this.bgmEnabled) this.bgmAudio.pause();
    else if (this.currentBgm >= 0) this.playBgm(this.currentBgm);
  }

  fail(error: Error) {
    const message = el('p', 'sapp-player-error', error?.message || String(error));
    message.setAttribute('role', 'alert');
    this.host.prepend(message);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearAutoTimer();
    if (this.typeTimer) clearInterval(this.typeTimer);
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.src = '';
    this.bgmAudio.src = '';
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.controls.destroy();
    this.events.abort();
  }
}
