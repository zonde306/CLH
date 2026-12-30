import { StoryControls } from '../../../app/viewer/story-controls.ts';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, loadSpineAsset, createSpine, assetUrl,
  drawStandOnCanvas, layoutStands,
} from './spine-common.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

export class KyonyuStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  cgImage: HTMLImageElement;
  standsCanvas: HTMLCanvasElement;
  dcgWrap: HTMLElement;
  flashLayer: HTMLElement;
  curtainLayer: HTMLElement;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  voiceBadge: HTMLButtonElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  status: HTMLElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  bgvAudio: HTMLAudioElement;
  ambAudio: HTMLAudioElement;
  currentBgSeKey = '';

  resolveMedia: ReturnType<typeof makeMediaResolver>;
  assetRoot: string;
  asset: (file: string) => string;

  data: any = null;
  frames: any[] = [];
  position = -1;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  currentBgmTag = '';
  currentBgvKey = '';
  currentDcgKey = '';
  currentBgTag = '';
  currentCgTag = '';
  voiceSeq = 0;
  renderSeq = 0;

  dcgApp: any = null;
  dcgSpine: any = null;
  dcgRaf = 0;
  dcgLastTime = 0;

  autoTimer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || (this.asset('') || 'library/');
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('kb-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '巨乳ファンタジー バーストX 剧情播放器（点击画面或按空格继续）');

    this.stage = node('div', 'kb-stage');
    this.bgImage = node('img', 'kb-bg');
    this.bgImage.alt = '';
    this.cgImage = node('img', 'kb-cg');
    this.cgImage.alt = '';
    this.cgImage.style.display = 'none';
    this.standsCanvas = node('canvas', 'kb-stands-canvas');
    this.dcgWrap = node('div', 'kb-dcg-wrap');
    this.dcgWrap.style.display = 'none';
    this.flashLayer = node('div', 'kb-flash-layer');
    this.curtainLayer = node('div', 'kb-curtain-layer');

    this.voiceBadge = node('button', 'kb-voice-badge', '🔊 重播语音') as HTMLButtonElement;
    this.voiceBadge.type = 'button';
    this.voiceBadge.hidden = true;
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.playCurrentVoice(); }, { signal: this.events.signal });

    this.dialogue = node('div', 'kb-dialogue');
    this.speakerEl = node('strong', 'kb-speaker');
    this.textEl = node('p', 'kb-text');
    this.dialogue.append(this.speakerEl, this.textEl, node('span', 'kb-hint', '▼'));

    this.backlogOverlay = node('div', 'kb-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'kb-backlog-head');
    const blClose = node('button', 'secondary-button', '关闭') as HTMLButtonElement;
    blClose.type = 'button';
    blClose.addEventListener('click', () => { this.backlogOverlay.hidden = true; }, { signal: this.events.signal });
    blHead.append(node('strong', '', '台词回溯'), blClose);
    this.backlogList = node('div', 'kb-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);

    this.stage.append(this.bgImage, this.cgImage, this.standsCanvas, this.dcgWrap, this.flashLayer, this.curtainLayer, this.voiceBadge, this.dialogue, this.backlogOverlay);

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.loop = true; this.bgmAudio.volume = 0.3;
    this.bgvAudio = new Audio(); this.bgvAudio.loop = true; this.bgvAudio.volume = 0.45;
    this.ambAudio = new Audio(); this.ambAudio.loop = true; this.ambAudio.volume = 0.25;
    this.voiceAudio.addEventListener('ended', () => this.scheduleAuto(true), { signal: this.events.signal });

    this.stage.addEventListener('click', e => {
      if (!this.backlogOverlay.hidden) return;
      const target = e.target as HTMLElement;
      if (target.closest('button')) return;
      this.step(1);
    }, { signal: this.events.signal });

    host.addEventListener('keydown', e => {
      if (e.key === ' ' || e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); this.step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
      else if (e.key === 'Escape') { this.backlogOverlay.hidden = true; }
    }, { signal: this.events.signal });

    this.status = node('span', 'kb-position', '正在读取剧情…');
    this.controls = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart(),
    }, { className: 'kb-controls', position: this.status, onError: e => this.fail(e) });

    const extra = node('div', 'kb-extra-controls');
    extra.append(
      this.toolBtn('自动播放', b => { this.toggleAuto(b); }),
      this.toolBtn('跳至下句', () => this.skipToNextText()),
      this.toolBtn('语音：开', b => {
        this.voiceEnabled = !this.voiceEnabled;
        b.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
        if (!this.voiceEnabled) this.voiceAudio.pause();
      }),
      this.toolBtn('BGM：开', b => {
        this.bgmEnabled = !this.bgmEnabled;
        b.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
        if (this.bgmEnabled && this.currentBgmTag) this.playBgmByTag(this.currentBgmTag);
        else this.bgmAudio.pause();
      }),
    );
    const vol = node('input', 'kb-bgm-vol') as HTMLInputElement;
    vol.type = 'range'; vol.min = '0'; vol.max = '100'; vol.value = '30'; vol.title = 'BGM 音量';
    vol.addEventListener('input', () => { this.bgmAudio.volume = Number(vol.value) / 100; }, { signal: this.events.signal });
    extra.append(vol);
    const blBtn = this.toolBtn('台词回溯', () => this.showBacklog());
    extra.append(blBtn);

    host.append(this.stage, this.controls.element, extra);
  }

  private toolBtn(label: string, action: (btn: HTMLButtonElement) => void): HTMLButtonElement {
    const b = node('button', 'secondary-button', label) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); action(b); }, { signal: this.events.signal });
    return b;
  }

  async load(data: any) {
    this.data = data;
    this.frames = Array.isArray(data?.frames) ? data.frames : [];
    if (!this.frames.length) throw new Error('剧本内容为空。');
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = false;
    this.status.textContent = `1 / ${this.frames.length}`;
    this.restart();
  }

  fail(error: Error) {
    this.status.textContent = error?.message || '播放出错';
    this.options.onError?.(error);
  }

  restart() {
    this.clearAuto();
    this.currentBgTag = '';
    this.currentCgTag = '';
    this.currentBgmTag = '';
    this.currentBgvKey = '';
    this.currentBgSeKey = '';
    this.bgmAudio.pause();
    this.bgvAudio.pause();
    this.ambAudio.pause();
    this.voiceAudio.pause();
    this.goTo(0, true);
  }

  step(delta: number) {
    if (!this.frames.length) return;
    this.clearAuto();
    const target = Math.max(0, Math.min(this.frames.length - 1, this.position + delta));
    this.goTo(target, true);
  }

  go(index: number) {
    this.clearAuto();
    this.goTo(index, true);
  }

  skipToNextText() {
    if (!this.frames.length) return;
    for (let i = this.position + 1; i < this.frames.length; i++) {
      if (this.frames[i].text) { this.goTo(i, true); return; }
    }
    this.goTo(this.frames.length - 1, true);
  }

  private resolveFrameState(index: number): any {
    const state: any = { bg: '', bgPack: '', cg: '', cgPack: '', dcg: null, stands: [], bgm: '', bgv: null };
    const need = new Set(['bg', 'cg', 'dcg', 'stands', 'bgm', 'bgv', 'bgSe']);
    for (let i = index; i >= 0 && need.size > 0; i--) {
      const f = this.frames[i] || {};
      if (need.has('bg') && f.bg !== undefined) { state.bg = f.bg; state.bgPack = f.bgPack || ''; need.delete('bg'); }
      if (need.has('cg') && f.cg !== undefined) { state.cg = f.cg; state.cgPack = f.cgPack || ''; need.delete('cg'); }
      if (need.has('dcg') && f.dcg !== undefined) { state.dcg = f.dcg; need.delete('dcg'); }
      if (need.has('stands') && f.stands !== undefined) { state.stands = f.stands; need.delete('stands'); }
      if (need.has('bgm') && f.bgm !== undefined) { state.bgm = f.bgm; need.delete('bgm'); }
      if (need.has('bgv') && f.bgv !== undefined) { state.bgv = f.bgv; need.delete('bgv'); }
      if (need.has('bgSe') && f.bgSe !== undefined) { state.bgSe = f.bgSe; need.delete('bgSe'); }
    }
    return state;
  }

  private goTo(index: number, playAudio: boolean) {
    if (!this.frames.length) return;
    const clamped = Math.max(0, Math.min(this.frames.length - 1, index));
    const seq = ++this.renderSeq;
    this.position = clamped;
    const f = this.frames[clamped];
    const s = this.resolveFrameState(clamped);
    this.status.textContent = `${clamped + 1} / ${this.frames.length}`;
    try { localStorage.setItem(this.options.positionKey || 'kyonyuburstx-pos', String(clamped)); } catch { /* ignore */ }

    this.speakerEl.textContent = f.speaker || '';
    this.speakerEl.hidden = !this.speakerEl.textContent;
    this.textEl.textContent = f.text || f.note || '';

    // Background & static CG
    const bgTag = s.bg || '';
    if (bgTag !== this.currentBgTag) {
      this.currentBgTag = bgTag;
      if (bgTag) {
        this.resolveMedia('bg', bgTag, s.bgPack || '').then(res => {
          if (seq !== this.renderSeq && this.currentBgTag !== bgTag) return;
          if (this.currentBgTag === bgTag && res?.file) {
            this.bgImage.src = assetUrl(this.assetRoot, res.file);
            this.bgImage.style.opacity = '1';
          }
        }).catch(() => {});
      } else {
        this.bgImage.style.opacity = '0';
      }
    }

    const cgTag = s.cg || '';
    if (cgTag !== this.currentCgTag) {
      this.currentCgTag = cgTag;
      if (cgTag) {
        this.cgImage.style.display = 'block';
        this.resolveMedia('cg', cgTag, s.cgPack || '').then(res => {
          if (this.currentCgTag !== cgTag) return;
          if (res?.file) {
            this.cgImage.src = assetUrl(this.assetRoot, res.file);
            this.cgImage.style.opacity = '1';
          }
        }).catch(() => {});
      } else {
        this.cgImage.style.display = 'none';
      }
    } else if (!cgTag) {
      this.cgImage.style.display = 'none';
    }

    // Dynamic HCG Spine or standing portraits
    if (s.dcg && s.dcg.id) {
      this.standsCanvas.style.display = 'none';
      this.syncDcg(s.dcg, seq);
    } else {
      this.stopDcg();
      this.standsCanvas.style.display = 'block';
      this.renderStands(s.stands || [], seq).catch(() => {});
    }

    // BGM
    const bgmState = s.bgm || '';
    if (bgmState !== this.currentBgmTag) {
      this.currentBgmTag = bgmState;
      if (playAudio) {
        if (this.bgmEnabled && bgmState && bgmState !== 'non') this.playBgmByTag(bgmState);
        else { this.bgmAudio.pause(); this.currentBgmTag = ''; }
      }
    }
    if (playAudio) {
      if (bgmState && bgmState !== 'non' && this.bgmEnabled && this.bgmAudio.paused) this.playBgmByTag(bgmState);
      this.syncBgv(s.bgv || null);
      this.syncBgSe(s.bgSe || null);
    }

    // Voice + SE + ambient voice
    if (playAudio) {
      if (f.voice && this.voiceEnabled) {
        this.voiceBadge.hidden = false;
        this.playCurrentVoice();
      } else {
        this.voiceSeq++;
        this.voiceAudio.pause();
        this.voiceBadge.hidden = true;
      }
      for (const se of (f.se || []).slice(0, 3)) this.playSe(se);
    } else {
      this.voiceBadge.hidden = !f.voice;
    }

    if (f.fx) this.triggerEffect(f.fx);
    if (this.autoPlay) this.scheduleAuto(!f.voice || !this.voiceEnabled);
  }

  private playCurrentVoice() {
    const f = this.frames[this.position];
    if (!f?.voice || !this.voiceEnabled) return;
    const seq = ++this.voiceSeq;
    this.resolveMedia('voice', f.voice, f.voicePack || '').then(res => {
      if (seq !== this.voiceSeq || this.destroyed) return;
      this.voiceAudio.src = assetUrl(this.assetRoot, res.file);
      this.voiceAudio.play().catch(() => {});
    }).catch(err => console.warn('[kyonyuburstx] 剧情语音拉取失败', f.voice, err?.message || err));
  }

  private async playBgmByTag(tag: string) {
    try {
      const res = await this.resolveMedia('bgm', tag);
      if (this.currentBgmTag !== tag && this.currentBgmTag !== '') return;
      if (!this.bgmEnabled) return;
      const url = assetUrl(this.assetRoot, res.file);
      if (this.bgmAudio.src !== url) this.bgmAudio.src = url;
      await this.bgmAudio.play().catch(() => {});
    } catch (err: any) {
      console.warn('[kyonyuburstx] BGM 拉取失败', tag, err?.message || err);
    }
  }

  private playSe(se: { tag: string; vol?: number }) {
    this.resolveMedia('se', se.tag).then(res => {
      if (this.destroyed) return;
      const a = new Audio(assetUrl(this.assetRoot, res.file));
      a.volume = Math.min(1, Math.max(0.05, se.vol ?? 0.7));
      a.play().catch(() => {});
    }).catch(() => {});
  }

  private syncBgv(bgv: { tag: string; pack: string } | null) {
    if (!bgv || !bgv.tag) {
      this.currentBgvKey = '';
      this.bgvAudio.pause();
      return;
    }
    const key = `${bgv.pack}|${bgv.tag}`;
    if (key === this.currentBgvKey && !this.bgvAudio.paused) return;
    this.currentBgvKey = key;
    const seq = this.voiceSeq;
    this.resolveMedia('bgv', bgv.tag, bgv.pack || '').then(res => {
      if (this.destroyed || this.currentBgvKey !== key || seq !== this.voiceSeq) return;
      this.bgvAudio.src = assetUrl(this.assetRoot, res.file);
      this.bgvAudio.play().catch(() => {});
    }).catch(() => {});
  }

  private syncBgSe(bgSe: { tag: string; vol?: number } | null) {
    if (!bgSe || !bgSe.tag) {
      this.currentBgSeKey = '';
      this.ambAudio.pause();
      return;
    }
    const key = `${bgSe.tag}|${bgSe.vol ?? ''}`;
    if (key === this.currentBgSeKey && !this.ambAudio.paused) return;
    this.currentBgSeKey = key;
    this.ambAudio.volume = Math.min(1, Math.max(0.05, bgSe.vol ?? 0.25));
    this.resolveMedia('se', bgSe.tag).then(res => {
      if (this.destroyed || this.currentBgSeKey !== key) return;
      const url = assetUrl(this.assetRoot, res.file);
      if (this.ambAudio.src !== url) this.ambAudio.src = url;
      this.ambAudio.play().catch(() => {});
    }).catch(() => {});
  }

  private async renderStands(stands: any[], seq: number) {
    const canvas = this.standsCanvas;
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 960));
    const h = Math.max(180, Math.round(rect.height || 540));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const buffer = document.createElement('canvas');
    buffer.width = w; buffer.height = h;
    const bctx = buffer.getContext('2d');
    if (!bctx) return;

    // Sort display order by position, preserve relative order of duplicates
    const sorted = stands.slice(0, 3).sort((a, b) => (posRank(a.pos) - posRank(b.pos)));
    const layout = layoutStands(sorted);
    for (let i = 0; i < sorted.length; i++) {
      if (seq !== this.renderSeq) return;
      const st = sorted[i];
      const lay = layout[i];
      const groupId = st.g;
      const face = st.f || '01';
      const meta = await this.resolveMedia('portrait', groupId).catch(() => null);
      if (!meta || seq !== this.renderSeq) continue;
      const drawH = h * 0.86 * lay.hFactor * (st.size || 1);
      const cx = w * lay.cx;
      const topY = h - drawH - h * 0.02;
      await drawStandOnCanvas(bctx, this.assetRoot, meta, face, cx, topY, drawH);
    }
    if (seq !== this.renderSeq) return;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(buffer, 0, 0);
  }

  private ensureDcgApp(): any {
    if (this.dcgApp) return this.dcgApp;
    const app = new PIXI.Application({
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      resizeTo: this.dcgWrap,
    });
    app.ticker.stop();
    const c = app.view as HTMLCanvasElement;
    c.className = 'kb-dcg-canvas';
    c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
    this.dcgWrap.append(c);
    this.dcgApp = app;
    return app;
  }

  private async syncDcg(dcg: { id: string; ani?: string }, seq: number) {
    const loop = (dcg as any).loop !== false;
    const key = `${dcg.id}|${dcg.ani || ''}|${loop ? 1 : 0}`;
    this.dcgWrap.style.display = 'block';
    if (key === this.currentDcgKey && this.dcgSpine) return;
    this.currentDcgKey = key;
    try {
      const res = await this.resolveMedia('spine', dcg.id);
      if (seq !== this.renderSeq || this.currentDcgKey !== key || this.destroyed) return;
      const skelUrl = assetUrl(this.assetRoot, res.skel);
      const atlasUrl = assetUrl(this.assetRoot, res.atlas);
      const loaded = await loadSpineAsset(`${skelUrl}|${atlasUrl}`, skelUrl, atlasUrl);
      if (seq !== this.renderSeq || this.currentDcgKey !== key || this.destroyed) return;
      const app = this.ensureDcgApp();
      if (this.dcgSpine) {
        try { this.dcgSpine.removeFromParent(); this.dcgSpine.destroy({ children: true }); } catch { /* ignore */ }
        this.dcgSpine = null;
      }
      const sp = createSpine(loaded.skeletonData);
      const anims: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
      let want = dcg.ani && anims.includes(dcg.ani) ? dcg.ani : '';
      if (!want && dcg.ani) { const base = dcg.ani.replace(/_\d+$/, ''); want = anims.find(a => a === base || a.startsWith(base)) || ''; }
      if (!want) want = anims[0] || '';
      if (want) sp.state.setAnimation(0, want, loop);
      app.stage.addChild(sp);
      this.dcgSpine = sp;
      this.fitDcg();
      this.dcgLastTime = performance.now();
      if (this.dcgRaf) cancelAnimationFrame(this.dcgRaf);
      const tick = (now: number) => {
        if (!this.dcgSpine || this.dcgApp !== app || this.destroyed || this.dcgWrap.style.display === 'none') return;
        const dt = Math.min(0.1, Math.max(0, (now - this.dcgLastTime) / 1000));
        this.dcgLastTime = now;
        try {
          this.dcgSpine.state.update(dt);
          this.dcgSpine.state.apply(this.dcgSpine.skeleton);
          this.dcgSpine.skeleton.updateWorldTransform();
        } catch { /* ignore */ }
        app.render();
        this.dcgRaf = requestAnimationFrame(tick);
      };
      this.dcgRaf = requestAnimationFrame(tick);
    } catch (err: any) {
      console.warn('[kyonyuburstx] 动态 HCG 加载失败', dcg.id, err?.message || err);
    }
  }

  private fitDcg() {
    if (!this.dcgSpine || !this.dcgApp) return;
    try {
      const w = this.dcgWrap.clientWidth || 960;
      const h = this.dcgWrap.clientHeight || 540;
      this.dcgSpine.scale.set(1, 1);
      this.dcgSpine.position.set(0, 0);
      this.dcgSpine.update(0);
      const bounds = this.dcgSpine.getBounds();
      const bw = Math.max(1, bounds.width), bh = Math.max(1, bounds.height);
      const scale = Math.min(w / bw, h / bh) * 0.96;
      this.dcgSpine.scale.set(scale, scale);
      this.dcgSpine.position.set(w / 2 - (bounds.x + bw / 2) * scale, h / 2 - (bounds.y + bh / 2) * scale);
      this.dcgApp.render();
    } catch { /* ignore */ }
  }

  private stopDcg() {
    if (this.dcgWrap.style.display !== 'none') this.dcgWrap.style.display = 'none';
    if (!this.dcgSpine) return;
    if (this.dcgRaf) { cancelAnimationFrame(this.dcgRaf); this.dcgRaf = 0; }
    try { this.dcgSpine.removeFromParent(); this.dcgSpine.destroy({ children: true }); } catch { /* ignore */ }
    this.dcgSpine = null;
    this.currentDcgKey = '';
  }

  private triggerEffect(fx: string) {
    if (fx.includes('シェイク') || fx.includes('揺れ')) {
      this.stage.classList.remove('kb-shake', 'kb-shake-fast');
      void this.stage.offsetWidth;
      this.stage.classList.add(fx.includes('速い') ? 'kb-shake-fast' : 'kb-shake');
    }
    if (fx.includes('フラッシュ') || fx.includes('溶明')) {
      this.flashLayer.style.background = fx.includes('白幕') || fx.includes('溶明') ? '#fff' : '#fff';
      this.flashLayer.style.opacity = '0.85';
      setTimeout(() => { this.flashLayer.style.transition = 'opacity 380ms ease'; this.flashLayer.style.opacity = '0'; }, 60);
      setTimeout(() => { this.flashLayer.style.transition = ''; }, 520);
    }
    if (fx.includes('溶暗')) {
      const color = fx.includes('白幕') ? '#ffffff' : '#000000';
      this.curtainLayer.style.background = color;
      this.curtainLayer.style.transition = 'none';
      this.curtainLayer.style.opacity = '0.95';
      requestAnimationFrame(() => {
        this.curtainLayer.style.transition = 'opacity 520ms ease';
        this.curtainLayer.style.opacity = '0';
      });
    }
  }

  private toggleAuto(btn?: HTMLButtonElement) {
    this.autoPlay = !this.autoPlay;
    for (const b of this.host.querySelectorAll<HTMLButtonElement>('.kb-extra-controls button')) {
      if (b.textContent === '自动播放' || b.textContent === '自动：开') b.textContent = this.autoPlay ? '自动：开' : '自动播放';
    }
    if (btn) btn.textContent = this.autoPlay ? '自动：开' : '自动播放';
    if (this.autoPlay) this.scheduleAuto(true);
    else this.clearAuto();
  }

  private scheduleAuto(noVoice: boolean) {
    if (!this.autoPlay || this.destroyed) return;
    this.clearAuto();
    const f = this.frames[this.position];
    const textLen = String(f?.text || '').length;
    const wait = noVoice ? Math.max(1600, Math.min(9000, textLen * 110)) : 900;
    this.autoTimer = setTimeout(() => {
      if (!this.autoPlay || this.destroyed) return;
      if (this.position < this.frames.length - 1) this.step(1);
      else { this.autoPlay = false; this.toggleAutoOffLabels(); }
    }, wait);
  }

  private toggleAutoOffLabels() {
    for (const b of this.host.querySelectorAll<HTMLButtonElement>('.kb-extra-controls button')) {
      if (b.textContent === '自动：开') b.textContent = '自动播放';
    }
  }

  private clearAuto() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private showBacklog() {
    this.backlogList.replaceChildren();
    const end = Math.max(0, this.position);
    for (let i = 0; i <= end; i++) {
      const f = this.frames[i];
      if (!f.text && !f.speaker && !f.note) continue;
      const row = node('div', 'kb-backlog-row');
      row.append(node('strong', '', f.speaker || (f.text ? '' : '备注')), node('p', '', f.text || f.note || ''));
      row.addEventListener('click', e => { e.stopPropagation(); this.backlogOverlay.hidden = true; this.goTo(i, false); }, { signal: this.events.signal });
      this.backlogList.append(row);
    }
    this.backlogOverlay.hidden = false;
    this.backlogOverlay.scrollTop = this.backlogOverlay.scrollHeight;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.clearAuto();
    this.stopDcg();
    try { this.dcgApp?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.dcgApp = null;
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.bgvAudio.pause();
    this.ambAudio.pause();
    this.controls.destroy();
    this.host.replaceChildren();
    this.host.classList.remove('kb-reader');
  }
}

function posRank(p: string): number {
  if (p === '左') return 0;
  if (p === '右') return 2;
  return 1;
}
