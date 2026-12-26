import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { makeMediaResolver, loadSpineAsset, SpineCanvas, assetUrl } from './media.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface CompiledLine {
  t?: string; n?: string; face?: number; skin?: string; sa?: string[];
  bg?: string; bgm?: string; v?: string; cmd?: string; p?: string;
  to?: string; tag?: string; opts?: Array<{ text: string; to: string }>;
  sp?: { b: string; a: string }; cap?: string;
}

interface CastInfo { n?: string; sb?: string; sa?: string; tb?: string; ta?: string }

interface StoryStageState {
  bg: string;
  bgm: string;
  actors: number[];
  skins: Map<number, string>;
  spB: string; spA: string; spAnim: string; spSkin: string;
}

interface ActorSlot {
  root: HTMLElement;
  stage: SpineCanvas;
  mountHost: HTMLElement;
  img: HTMLImageElement;
  face: number;
  skin: string;
  loaded: boolean;
  imgSeq: number;
}

const cleanText = (s: unknown): string =>
  String(s ?? '')
    .replace(/<name>/gi, 'あなた')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .trim();

const cleanBg = (s: string): string => s.replace(/\\/g, '/').trim();
const isStopBgm = (s: string) => ['stop', 'none', 'off', '0', 'void'].includes(s.toLowerCase());

function speakerFor(ln: { n?: string; face?: number }, cast: Record<string, CastInfo>): string {
  if (ln.n) return cleanText(ln.n);
  if (ln.face && cast[String(ln.face)]?.n) return cleanText(cast[String(ln.face)].n);
  return '';
}

export class AllianceSagesStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  asset: (file: string) => string;
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  events = new AbortController();

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  cgWrap: HTMLElement;
  actorsWrap: HTMLElement;
  flashEl: HTMLElement;
  titleBanner: HTMLElement;
  choiceBox: HTMLElement;
  choiceButtons: HTMLDivElement;
  backlogEl: HTMLElement;
  backlogList: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  positionEl: HTMLElement;

  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  autoButton: HTMLButtonElement;

  controls: StoryControls;
  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;

  data: any = null;
  lines: CompiledLine[] = [];
  cast: Record<string, CastInfo> = {};
  tagIndex = new Map<string, number>();
  position = -1;
  destroyed = false;
  voiceSeq = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  bannerTimer: ReturnType<typeof setTimeout> | null = null;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  userInteracted = false;

  currentBg = '';
  lastBgRequest = '';
  currentBgm = '';
  currentVoice = '';
  currentSpKey = '';
  cgSeq = 0;
  bgSeq = 0;

  slots: ActorSlot[] = [];
  cgStage: SpineCanvas | null = null;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('asr-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'アライアンスセージス 剧情播放器（点击画面或按空格继续）');

    this.stage = node('div', 'asr-stage');
    this.bgImage = node('img', 'asr-bg');
    this.bgImage.alt = '';
    this.cgWrap = node('div', 'asr-cg-stage');
    this.cgWrap.hidden = true;
    this.actorsWrap = node('div', 'asr-actors');
    this.flashEl = node('div', 'asr-flash');
    this.titleBanner = node('div', 'asr-banner');
    this.titleBanner.hidden = true;
    this.voiceBadge = node('button', 'asr-voice-badge', '🔊 重播语音') as HTMLButtonElement;
    this.voiceBadge.type = 'button';
    this.voiceBadge.hidden = true;
    this.voiceBadge.dataset.tag = '';

    this.dialogue = node('div', 'asr-dialogue');
    this.speakerEl = node('strong', 'asr-speaker');
    this.textEl = node('p', 'asr-text');
    this.dialogue.append(this.speakerEl, this.textEl, node('span', 'asr-next-hint', '▼'));

    this.choiceBox = node('div', 'asr-choice');
    this.choiceButtons = node('div', 'asr-choice-list');
    this.choiceBox.append(node('strong', 'asr-choice-title', '请选择行动'), this.choiceButtons);
    this.choiceBox.hidden = true;

    this.backlogEl = node('div', 'asr-backlog');
    const blHead = node('div', 'asr-backlog-head');
    const blClose = node('button', 'secondary-button', '关闭') as HTMLButtonElement;
    blClose.type = 'button';
    blClose.addEventListener('click', e => { e.stopPropagation(); this.backlogEl.hidden = true; }, { signal: this.events.signal });
    blHead.append(node('strong', '', '台词回溯'), blClose);
    this.backlogList = node('div', 'asr-backlog-list');
    this.backlogEl.append(blHead, this.backlogList);
    this.backlogEl.hidden = true;

    this.stage.append(
      this.bgImage, this.cgWrap, this.actorsWrap,
      this.flashEl, this.titleBanner, this.choiceBox, this.backlogEl,
      this.voiceBadge, this.dialogue,
    );

    for (let i = 0; i < 2; i++) {
      const rootEl = node('div', 'asr-actor-slot');
      rootEl.hidden = true;
      const mountHost = node('div', 'asr-actor-mount');
      mountHost.style.cssText = 'position:absolute;inset:0;';
      const img = node('img', 'asr-actor-img');
      img.style.cssText = 'width:100%;height:100%;object-fit:contain;object-position:bottom;';
      img.hidden = true;
      rootEl.append(mountHost, img);
      this.actorsWrap.append(rootEl);
      this.slots.push({ root: rootEl, stage: new SpineCanvas(mountHost), mountHost, img, face: 0, skin: '', loaded: false, imgSeq: 0 });
    }

    const cgMount = node('div', 'asr-cg-mount');
    cgMount.style.cssText = 'position:absolute;inset:0;';
    this.cgWrap.append(cgMount);
    this.cgStage = new SpineCanvas(cgMount);
    this.cgStage.setCover(true);

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.loop = true; this.bgmAudio.volume = 0.3;

    this.stage.addEventListener('click', e => {
      if (!this.backlogEl.hidden) return;
      const target = e.target as HTMLElement;
      if (target.closest('button')) return;
      this.userInteracted = true;
      this.step(1);
    }, { signal: this.events.signal });

    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.replayVoice(); }, { signal: this.events.signal });

    host.addEventListener('keydown', e => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === ' ' || e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); this.userInteracted = true; this.step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.userInteracted = true; this.step(-1); }
      else if (e.key === 'Escape' && !this.backlogEl.hidden) { e.preventDefault(); this.backlogEl.hidden = true; }
    }, { signal: this.events.signal });

    this.positionEl = node('span', 'asr-position', '正在读取剧情…');
    this.controls = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart(),
    }, { className: 'asr-controls', position: this.positionEl, onError: e => this.fail(e) });

    const extra = node('div', 'asr-extra-controls');
    const toolBtn = (label: string, fn: () => void) => {
      const b = node('button', 'secondary-button', label) as HTMLButtonElement;
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); this.userInteracted = true; fn(); }, { signal: this.events.signal });
      extra.append(b);
      return b;
    };
    this.autoButton = toolBtn('自动播放', () => this.toggleAuto());
    toolBtn('跳过演出', () => this.skipToNextText());
    this.voiceButton = toolBtn('语音：开', () => this.toggleVoice());
    this.bgmButton = toolBtn('BGM：开', () => this.toggleBgm());
    toolBtn('台词回溯', () => this.toggleBacklog());
    toolBtn('重播语音', () => this.replayVoice());

    const vol = node('input', 'asr-bgm-vol') as HTMLInputElement;
    vol.type = 'range'; vol.min = '0'; vol.max = '100'; vol.value = '30'; vol.title = 'BGM 音量';
    vol.addEventListener('click', e => e.stopPropagation(), { signal: this.events.signal });
    vol.addEventListener('input', () => { this.bgmAudio.volume = Number(vol.value) / 100; }, { signal: this.events.signal });
    extra.append(vol);

    host.append(this.stage, this.controls.element, extra);
  }

  async load(data: any) {
    this.data = data;
    this.lines = Array.isArray(data?.lines) ? data.lines : [];
    this.cast = (data?.cast && typeof data.cast === 'object') ? data.cast : {};
    if (!this.lines.length) throw new Error('剧本内容为空。');
    this.tagIndex.clear();
    for (let i = 0; i < this.lines.length; i++) {
      const tag = this.lines[i].tag;
      if (tag && !this.tagIndex.has(tag.toLowerCase())) this.tagIndex.set(tag.toLowerCase(), i);
    }
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = false;

    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.options.positionKey || '') || '');
      if (Number.isInteger(saved) && saved > 0 && saved < this.lines.length) start = saved;
    } catch { /* ignore */ }
    this.position = -1;
    this.goTo(this.findNavStop(start, 1), true);
  }

  fail(error: Error) {
    this.positionEl.textContent = error?.message || '播放出错';
    this.options.onError?.(error);
  }

  private isNavStop(i: number): boolean {
    const ln = this.lines[i];
    return !!(ln && (ln.t || ln.cap || (ln.opts && ln.opts.length)));
  }

  private findNavStop(start: number, dir: number): number {
    let i = Math.max(0, Math.min(this.lines.length - 1, start));
    const step = dir >= 0 ? 1 : -1;
    let guard = 0;
    while (i >= 0 && i < this.lines.length - 1 && !this.isNavStop(i) && guard < this.lines.length) {
      i += step;
      guard++;
    }
    return Math.max(0, Math.min(this.lines.length - 1, i));
  }

  restart() {
    this.clearAuto();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.currentBgm = '';
    this.position = -1;
    this.goTo(this.findNavStop(0, 1), true);
  }

  step(delta: number) {
    if (!this.lines.length) return;
    this.clearAuto();
    if (delta > 0) {
      const cur = this.lines[this.position];
      if (cur?.opts?.length) return;
      if (cur?.to) {
        const key = cur.to.toLowerCase();
        const target = this.tagIndex.get(key);
        if (target !== undefined) { this.goTo(this.findNavStop(target + 1, 1), true); return; }
        if (key === 'end') { this.goTo(this.lines.length - 1, true); return; }
      }
    }
    this.goTo(this.findNavStop(this.position + delta, delta >= 0 ? 1 : -1), true);
  }

  skipToNextText() {
    if (!this.lines.length) return;
    this.clearAuto();
    for (let i = this.position + 1; i < this.lines.length; i++) {
      if (this.lines[i].t || this.lines[i].opts?.length) { this.goTo(i, false); return; }
    }
    this.goTo(this.lines.length - 1, false);
  }

  private computeStateUpTo(idx: number): StoryStageState {
    const st: StoryStageState = { bg: '', bgm: '', actors: [], skins: new Map(), spB: '', spA: '', spAnim: '', spSkin: '' };
    for (let i = 0; i <= idx && i < this.lines.length; i++) {
      const l = this.lines[i];
      if (l.bg) st.bg = cleanBg(l.bg);
      if (l.bgm !== undefined) st.bgm = l.bgm.trim();
      if (l.cmd === 'clear') { st.actors = []; st.skins.clear(); }
      if (l.face && l.face !== 99999 && this.cast[String(l.face)]) {
        if (l.skin) st.skins.set(l.face, l.skin);
        if (!st.actors.includes(l.face)) {
          st.actors.push(l.face);
          if (st.actors.length > 2) st.actors.shift();
        }
      }
      if (l.cmd === 'spine_on' && l.sp) {
        st.spB = l.sp.b; st.spA = l.sp.a; st.spAnim = ''; st.spSkin = '';
      } else if (l.cmd === 'spine_off') {
        st.spB = ''; st.spA = ''; st.spAnim = ''; st.spSkin = '';
      } else if (l.cmd === 'spine_anim' && l.p) st.spAnim = l.p;
      else if (l.cmd === 'spine_skin' && l.p) st.spSkin = l.p;
      if (l.cmd === 'clear_bg') st.bg = '';
    }
    return st;
  }

  private goTo(index: number, playAudio: boolean) {
    if (this.destroyed || !this.lines.length) return;
    const idx = Math.max(0, Math.min(this.lines.length - 1, index));
    const ln = this.lines[idx];
    this.position = idx;
    this.positionEl.textContent = `${idx + 1} / ${this.lines.length}`;
    try { localStorage.setItem(this.options.positionKey || 'asr-pos', String(idx)); } catch { /* ignore */ }

    const state = this.computeStateUpTo(idx);
    this.syncBackground(state.bg);
    this.syncBgm(state.bgm, playAudio || this.userInteracted);
    this.syncSpineCg(state);
    this.syncActors(state, ln.face, ln.sa);

    const text = ln.t ? cleanText(ln.t) : '';
    const speaker = speakerFor(ln, this.cast);
    this.speakerEl.textContent = speaker;
    this.speakerEl.hidden = !speaker;
    this.textEl.textContent = text || ln.cap || '';

    if (ln.cmd === 'sub_title' && (ln.cap || text)) this.showBanner(ln.cap || text);
    if (ln.cmd === 'impact') this.triggerEffect('shake');
    else if (ln.cmd === 'flash') this.triggerEffect('active');
    if (ln.cmd === 'clear_bg') this.bgImage.style.opacity = '0';

    if (playAudio) {
      this.voiceSeq++;
      if (ln.v && this.voiceEnabled) this.playVoice(ln.v);
      else { this.voiceAudio.pause(); this.currentVoice = ''; this.voiceBadge.hidden = true; }
    }
    this.renderChoices(ln.opts || []);
    if (this.autoPlay) this.scheduleAuto(ln);
  }

  private async syncBackground(bg: string) {
    if (bg === this.lastBgRequest) return;
    this.lastBgRequest = bg;
    if (!bg) return;
    this.bgSeq++;
    const reqSeq = this.bgSeq;
    try {
      const res = await this.resolveMedia('bg', bg);
      if (this.destroyed || reqSeq !== this.bgSeq) return;
      this.currentBg = assetUrl(this.assetRoot, String(res.file));
      this.bgImage.src = this.currentBg;
      this.bgImage.style.opacity = '1';
    } catch { /* keep previous bg */ }
  }

  private syncBgm(bgm: string, canPlay: boolean) {
    const tag = (bgm || '').trim();
    if (!tag || isStopBgm(tag)) {
      if (this.bgmAudio.src) this.bgmAudio.pause();
      this.currentBgm = '';
      return;
    }
    if (tag !== this.currentBgm) {
      this.currentBgm = tag;
      this.resolveMedia('bgm', tag)
        .then(res => {
          if (this.destroyed || this.currentBgm !== tag) return;
          this.bgmAudio.src = assetUrl(this.assetRoot, String(res.file));
          this.bgmAudio.loop = true;
          if (this.bgmEnabled && canPlay) this.bgmAudio.play().catch(() => {});
        })
        .catch(() => {});
    } else if (this.bgmEnabled && canPlay && this.bgmAudio.paused && this.bgmAudio.src) {
      this.bgmAudio.play().catch(() => {});
    }
  }

  private async syncSpineCg(state: StoryStageState) {
    const key = state.spB && state.spA ? `${state.spB}/${state.spA}` : '';
    if (!key) {
      if (this.currentSpKey) {
        this.currentSpKey = '';
        this.cgSeq++;
        this.cgStage?.clear();
        this.cgWrap.hidden = true;
      }
      this.actorsWrap.style.visibility = '';
      return;
    }
    this.actorsWrap.style.visibility = 'hidden';
    if (key !== this.currentSpKey) {
      this.currentSpKey = key;
      this.cgSeq++;
      const cgSeq = this.cgSeq;
      try {
        const res = await this.resolveMedia('spine', key);
        const entry = await loadSpineAsset(assetUrl(this.assetRoot, String(res.file)), assetUrl(this.assetRoot, String(res.atlas)));
        if (this.destroyed || cgSeq !== this.cgSeq || this.currentSpKey !== key) return;
        this.cgWrap.hidden = false;
        const anim = (state.spAnim && entry.animations.includes(state.spAnim) && state.spAnim)
          || (res.defaultAnimation && entry.animations.includes(String(res.defaultAnimation)) && String(res.defaultAnimation))
          || entry.animations[0] || '';
        this.cgStage?.setSkeleton(entry, anim, true, state.spSkin);
      } catch { /* keep previous */ }
    } else if (this.cgStage) {
      this.cgWrap.hidden = false;
      if (state.spSkin) this.cgStage.setSkin(state.spSkin);
      if (state.spAnim && this.cgStage.currentAnimation !== state.spAnim) {
        this.cgStage.setAnimation(state.spAnim, !/^(cum|end)/i.test(state.spAnim));
      }
    }
  }

  private syncActors(state: StoryStageState, speakerFace: number | undefined, sa: string[] | undefined) {
    const desired = state.actors.slice(0, 2);
    const nextFace = [0, 0];
    const usedSlots = new Set<number>();
    for (let s = 0; s < 2; s++) {
      const f = this.slots[s].face;
      if (f && desired.includes(f)) { nextFace[s] = f; usedSlots.add(s); }
    }
    const assignedFaces = nextFace.filter(f => f > 0);
    for (const f of desired) {
      if (assignedFaces.includes(f)) continue;
      let target = 0;
      for (let s = 0; s < 2; s++) {
        if (!usedSlots.has(s) && !nextFace[s]) { target = s; break; }
      }
      nextFace[target] = f;
      usedSlots.add(target);
      assignedFaces.push(f);
    }

    const visibleSlots = nextFace.map((v, idx) => (v > 0 ? idx : -1)).filter(idx => idx >= 0);
    for (let s = 0; s < 2; s++) {
      const slot = this.slots[s];
      const f = nextFace[s];
      if (!f) { slot.root.hidden = true; continue; }
      slot.root.hidden = false;
      if (visibleSlots.length === 1) slot.root.style.left = '50%';
      else slot.root.style.left = s === visibleSlots[0] ? '29%' : '71%';
      slot.root.style.width = visibleSlots.length === 1 ? '48%' : '50%';
      slot.root.classList.toggle('dimmed', !!speakerFace && speakerFace !== 99999 && speakerFace !== f);
      slot.root.dataset.face = String(f);
      const skin = state.skins.get(f) || '';
      if (slot.face !== f || !slot.loaded) this.loadActorSlot(slot, f, skin);
      else if (skin && skin !== slot.skin) { if (slot.stage.setSkin(skin)) slot.skin = skin; }
      if (f === speakerFace && Array.isArray(sa) && sa.length && slot.loaded) slot.stage.playSkinAnimate(sa);
    }
  }

  private async loadActorSlot(slot: ActorSlot, face: number, skin: string) {
    const mySeq = ++slot.imgSeq;
    slot.face = face;
    slot.loaded = false;
    slot.skin = skin;
    slot.mountHost.style.visibility = 'hidden';
    slot.img.hidden = true;
    slot.stage.clear();

    const info = this.cast[String(face)] || {};
    const applyStatic = async () => {
      if (!info.tb || !info.ta) return false;
      try {
        const res = await this.resolveMedia('tachie', `${info.tb}/${info.ta}`);
        if (this.destroyed || slot.imgSeq !== mySeq || slot.face !== face) return true;
        slot.img.src = assetUrl(this.assetRoot, String(res.file));
        slot.img.hidden = false;
        slot.mountHost.style.visibility = 'hidden';
        slot.loaded = true;
        return true;
      } catch { return false; }
    };

    if (info.sb && info.sa) {
      try {
        const res = await this.resolveMedia('spine', `${info.sb}/${info.sa}`);
        const entry = await loadSpineAsset(assetUrl(this.assetRoot, String(res.file)), assetUrl(this.assetRoot, String(res.atlas)));
        if (this.destroyed || slot.imgSeq !== mySeq || slot.face !== face) return;
        slot.mountHost.style.visibility = 'visible';
        slot.img.hidden = true;
        const resDef = String(res.defaultAnimation || '');
        let idle = entry.animations[0] || '';
        if (resDef && entry.animations.includes(resDef)) idle = resDef;
        if (entry.animations.includes('idle')) idle = 'idle';
        slot.stage.setSkeleton(entry, idle, true, skin && entry.skins.includes(skin) ? skin : '');
        slot.loaded = true;
        return;
      } catch {
        if (await applyStatic()) return;
      }
    } else {
      await applyStatic();
    }
    if (slot.imgSeq === mySeq) slot.loaded = true;
  }

  private renderChoices(opts: Array<{ text: string; to: string }>) {
    this.choiceButtons.replaceChildren();
    if (!opts.length) { this.choiceBox.hidden = true; return; }
    this.clearAuto();
    this.choiceBox.hidden = false;
    for (const opt of opts) {
      const btn = node('button', 'asr-choice-btn', cleanText(opt.text)) as HTMLButtonElement;
      btn.type = 'button';
      btn.dataset.to = opt.to;
      btn.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        this.userInteracted = true;
        this.chooseOption(opt);
      }, { signal: this.events.signal });
      this.choiceButtons.append(btn);
    }
  }

  private chooseOption(opt: { text: string; to: string }) {
    this.choiceBox.hidden = true;
    const key = String(opt.to || '').toLowerCase();
    let target = this.tagIndex.get(key);
    if (target === undefined && key) {
      for (const [tag, idx] of this.tagIndex) {
        if (tag.endsWith(key)) { target = idx; break; }
      }
    }
    if (target === undefined) this.goTo(this.findNavStop(this.position + 1, 1), true);
    else this.goTo(this.findNavStop(target + 1, 1), true);
  }

  private playVoice(v: string) {
    this.voiceSeq++;
    const seq = this.voiceSeq;
    this.currentVoice = v;
    this.voiceBadge.dataset.tag = v;
    this.voiceBadge.hidden = false;
    this.resolveMedia('voice', v)
      .then(res => {
        if (this.destroyed || seq !== this.voiceSeq || this.currentVoice !== v) return;
        this.voiceAudio.src = assetUrl(this.assetRoot, String(res.file));
        this.voiceAudio.currentTime = 0;
        this.voiceAudio.play().catch(() => {});
      })
      .catch(() => { if (seq === this.voiceSeq) this.voiceBadge.hidden = true; });
  }

  replayVoice() {
    if (!this.currentVoice) {
      const ln = this.lines[this.position];
      if (ln?.v) this.playVoice(ln.v);
      return;
    }
    if (this.voiceAudio.src) {
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {});
    } else this.playVoice(this.currentVoice);
  }

  private toggleVoice() {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
    if (this.voiceEnabled) this.replayVoice();
    else { this.voiceSeq++; this.voiceAudio.pause(); }
  }

  private toggleBgm() {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
    if (this.bgmEnabled) this.syncBgm(this.currentBgm, true);
    else this.bgmAudio.pause();
  }

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoButton.textContent = this.autoPlay ? '停止自动' : '自动播放';
    if (this.autoPlay) this.scheduleAuto(this.lines[this.position]); else this.clearAuto();
  }

  private clearAuto() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private scheduleAuto(ln: CompiledLine | undefined) {
    this.clearAuto();
    if (!this.autoPlay || !ln || (ln.opts && ln.opts.length)) return;
    const delay = Math.max(1600, Math.min(9000, (ln.t || '').length * 95 + 1200));
    this.autoTimer = setTimeout(() => {
      if (!this.autoPlay || this.destroyed || !this.host.isConnected || document.hidden) return;
      this.step(1);
    }, delay);
  }

  private showBanner(text: string) {
    this.titleBanner.textContent = text;
    this.titleBanner.hidden = false;
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => { this.titleBanner.hidden = true; }, 3200);
  }

  private triggerEffect(cls: string) {
    this.flashEl.classList.remove('active');
    this.stage.classList.remove('shake');
    void this.stage.offsetWidth;
    if (cls === 'shake') this.stage.classList.add('shake');
    else this.flashEl.classList.add('active');
  }

  private toggleBacklog() {
    if (!this.backlogEl.hidden) { this.backlogEl.hidden = true; return; }
    this.backlogList.replaceChildren();
    const entries: HTMLElement[] = [];
    for (let i = this.position; i >= 0 && entries.length < 90; i--) {
      const ln = this.lines[i];
      if (ln.t || ln.cap) {
        const wrap = node('div', 'asr-backlog-item');
        if (ln.cap) wrap.append(node('div', 'asr-backlog-cap', cleanText(ln.cap)));
        if (ln.t) {
          const spk = speakerFor(ln, this.cast);
          if (spk) wrap.append(node('strong', '', spk));
          wrap.append(node('p', '', cleanText(ln.t)));
        }
        entries.push(wrap);
      }
    }
    entries.reverse();
    for (const e of entries) this.backlogList.append(e);
    this.backlogEl.hidden = false;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.clearAuto();
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    for (const s of this.slots) s.stage.destroy();
    this.cgStage?.destroy();
    this.host.replaceChildren();
  }
}
