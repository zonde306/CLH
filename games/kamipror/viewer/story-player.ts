import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { acquireSpineModel, Spine, animationNamesOf } from './spine42.ts';
import { planFilmSlices, isBlackFilmUrl, firstUsableFilmUrls, firstRealFilmFrameIndex } from '../src/film.ts';
import { isBlackBgUrl, firstUsableBgUrl, firstRealBgFrameIndex } from '../src/ks.ts';

interface FilmSlice { img: HTMLImageElement; sy: number; sh: number }

const LOGICAL_W = 960;
const LOGICAL_H = 640;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

interface ActiveSpine {
  variableId: number;
  assetId: number;
  spine: Spine;
  names: string[];
  animSig: string;
  currentLoop: string;
  currentTrans: string;
}

export class KamiprorStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  destroyed = false;

  mode: 'ks' | 'ksd' | 'film' = 'ks';
  data: any = null;
  bundle: any = null;
  manifest: any = null;
  frames: any[] = [];
  urls: string[] = [];
  audio: string[] = [];
  maxPage = 0;
  page = 0;

  apiBase: string;
  urlCache = new Map<string, Promise<string>>();

  frame: HTMLElement;
  stage: HTMLElement;
  bgImg: HTMLImageElement;
  portraitBox: HTMLElement;
  filmImg: HTMLImageElement;
  filmCanvas: HTMLCanvasElement;
  filmCtx: CanvasRenderingContext2D | null;
  pixiBox: HTMLElement;
  statusOverlay: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  voiceBtn: HTMLButtonElement;
  bgmBadge: HTMLElement;

  positionEl: HTMLElement;
  toolbar: StoryControls;
  autoBtn: HTMLButtonElement;
  logBtn: HTMLButtonElement;
  hideBtn: HTMLButtonElement;
  jumpSelect: HTMLSelectElement;
  logPanel: HTMLElement;
  history: { page: number; name: string; text: string }[] = [];

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  currentVoiceSrc = '';
  bgmKey = '';
  currentBgmCdn = '';
  bgmCdnToken = 0;

  renderToken = 0;
  filmTimer: ReturnType<typeof setInterval> | null = null;
  filmTimerKey = '';
  filmPlaylistSig = '';
  filmPlaylist: FilmSlice[] = [];
  filmFrameIndex = 0;
  filmLoop = true;
  filmSeq = 0;
  filmImageCache = new Map<string, Promise<HTMLImageElement>>();
  filmFirstRealIndex = 0;
  filmDefaultFilms: string[] = [];
  filmVeil = 0;
  ksInitialBgUrl = '';
  ksFirstRealBgIndex = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  quakeTimer: ReturnType<typeof setTimeout> | null = null;
  autoPlay = false;
  resizeObserver: ResizeObserver | null = null;

  app: PIXI.Application | null = null;
  rafId: number | null = null;
  lastTick = 0;
  modelCache = new Map<number, { spineData: any; release: () => void }>();
  activeSpines = new Map<number, ActiveSpine>();

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    const libRoot = String(options.assetRoot || (typeof options.asset === 'function' ? options.asset('') : ''));
    this.apiBase = libRoot.replace(/\/library\/?$/, '/api/');

    host.classList.add('kp-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '神姫PROJECT R 剧情，点击画面或按空格继续');

    this.frame = el('div', 'kp-frame');
    this.stage = el('div', 'kp-stage');
    this.bgImg = el('img', 'kp-bg');
    this.bgImg.alt = '';
    this.portraitBox = el('div', 'kp-portraits');
    this.filmImg = el('img', 'kp-film');
    this.filmImg.alt = '';
    this.filmImg.hidden = true;
    this.filmCanvas = el('canvas', 'kp-film-canvas');
    this.filmCanvas.width = LOGICAL_W;
    this.filmCanvas.height = LOGICAL_H;
    this.filmCanvas.hidden = true;
    this.filmCtx = this.filmCanvas.getContext('2d');
    this.pixiBox = el('div', 'kp-pixi');
    this.pixiBox.hidden = true;
    this.statusOverlay = el('div', 'kp-status', '正在加载…');
    this.statusOverlay.hidden = true;

    this.dialogue = el('div', 'kp-dialogue');
    this.speaker = el('div', 'kp-speaker');
    this.text = el('div', 'kp-text');
    const tools = el('div', 'kp-d-tools');
    this.voiceBtn = el('button', 'kp-voice-btn', '♪ 重播语音');
    this.voiceBtn.type = 'button';
    this.voiceBtn.hidden = true;
    this.voiceBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (this.currentVoiceSrc) {
        this.voiceAudio.pause();
        this.voiceAudio.currentTime = 0;
        this.voiceAudio.play().catch(() => {});
      }
    }, { signal: this.events.signal });
    this.bgmBadge = el('div', 'kp-bgm-badge');
    this.bgmBadge.hidden = true;
    tools.append(this.bgmBadge, this.voiceBtn);
    this.dialogue.append(this.speaker, this.text, tools);

    this.stage.append(this.bgImg, this.portraitBox, this.filmImg, this.filmCanvas, this.pixiBox, this.statusOverlay, this.dialogue);
    this.frame.append(this.stage);

    this.positionEl = el('span', '', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => this.restart()
    }, { className: 'kp-controls', position: this.positionEl, onError: error => this.fail(error) });
    for (const btn of [this.toolbar.previous, this.toolbar.next, this.toolbar.restart]) btn.disabled = false;
    this.toolbar.restart.textContent = '从头播放';

    this.autoBtn = el('button', 'secondary-button', '自动播放');
    this.autoBtn.type = 'button';
    this.autoBtn.addEventListener('click', () => this.toggleAuto(), { signal: this.events.signal });
    this.logBtn = el('button', 'secondary-button', '回看');
    this.logBtn.type = 'button';
    this.logBtn.addEventListener('click', () => {
      this.logPanel.hidden = !this.logPanel.hidden;
      if (!this.logPanel.hidden) this.renderLog();
    }, { signal: this.events.signal });
    this.hideBtn = el('button', 'secondary-button', '隐藏文本');
    this.hideBtn.type = 'button';
    this.hideBtn.addEventListener('click', () => {
      const hidden = this.dialogue.classList.toggle('kp-hidden-box');
      this.hideBtn.textContent = hidden ? '显示文本' : '隐藏文本';
    }, { signal: this.events.signal });
    this.jumpSelect = el('select', 'kp-jump-select');
    this.jumpSelect.setAttribute('aria-label', '跳转到指定句');
    this.jumpSelect.addEventListener('change', () => {
      const target = Number(this.jumpSelect.value);
      if (Number.isInteger(target) && target >= 0 && target <= this.maxPage) this.goTo(target);
    }, { signal: this.events.signal });

    const nav = this.toolbar.element.querySelector('.story-controls-navigation');
    if (nav) nav.append(this.autoBtn, this.logBtn, this.hideBtn, this.jumpSelect);

    this.logPanel = el('div', 'kp-log-panel');
    this.logPanel.hidden = true;

    host.replaceChildren(this.frame, this.logPanel, this.toolbar.element);

    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.32;

    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,a,select,input')) return;
      this.next();
    }, { signal: this.events.signal });
    host.addEventListener('keydown', event => {
      if ((event.target as HTMLElement)?.closest('button,select,input,textarea')) return;
      if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.next(); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); this.prev(); }
      else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
    }, { signal: this.events.signal });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.fitStage());
      this.resizeObserver.observe(this.frame);
    }
  }

  assetUrl(rel: string): string {
    return this.options.asset ? this.options.asset(rel) : rel;
  }

  apiEndpoint(): string {
    return `${window.location.origin}${this.apiBase}media-resolve`;
  }

  fitStage() {
    const width = this.frame.clientWidth || 960;
    const scale = width / LOGICAL_W;
    this.frame.style.height = `${Math.round(LOGICAL_H * scale)}px`;
    this.stage.style.transform = `scale(${scale})`;
  }

  resolveCdn(url: string): Promise<string> {
    if (!url) return Promise.resolve('');
    let cached = this.urlCache.get(url);
    if (!cached) {
      cached = (async () => {
        try {
          const params = new URLSearchParams({ k: 'url', u: url });
          const res = await fetch(`${this.apiEndpoint()}?${params.toString()}`);
          if (res.ok) {
            const json = await res.json();
            if (json?.file) return this.assetUrl(json.file);
          }
        } catch { /* fallback to public CDN below */ }
        return url;
      })();
      this.urlCache.set(url, cached);
    }
    return cached;
  }

  setStatus(message: string) {
    this.statusOverlay.textContent = message || '';
    this.statusOverlay.hidden = !message;
  }

  async load(data: any) {
    if (data && data.kind === 'ksref') {
      this.setStatus('正在从公开 CDN 拉取剧本并编译…');
      const params = new URLSearchParams({ k: 'ks', u: String(data.dir6), s: String(data.id || this.metadata.id || '') });
      const res = await fetch(`${this.apiEndpoint()}?${params.toString()}`);
      const json = await res.json();
      if (this.destroyed) return;
      if (!res.ok || !json?.file) throw new Error(json?.error || '剧本拉取失败。');
      const fullRes = await fetch(`${this.assetUrl(String(json.file))}`);
      if (!fullRes.ok) throw new Error('编译后的剧本文件读取失败。');
      const full = await fullRes.json();
      await this.load(full);
      return;
    }

    if (data && data.kind === 'harem' && data.dir6) {
      this.setStatus('正在获取 H 场景资源（首次下载动态 CG 包并转码纹理，请稍候）…');
      const params = new URLSearchParams({ k: 'harem', u: String(data.dir6) });
      const res = await fetch(`${this.apiEndpoint()}?${params.toString()}`);
      const desc = await res.json();
      if (this.destroyed) return;
      if (!res.ok || !desc?.mode) throw new Error(desc?.error || 'H 场景资源解析失败。');
      const manifestRel: string = desc.mode === 'ksd' ? desc.bundle : desc.manifest;
      const mRes = await fetch(`${this.assetUrl(manifestRel)}`);
      if (!mRes.ok) throw new Error('H 场景资源清单读取失败。');
      const content = await mRes.json();
      if (this.destroyed) return;

      if (desc.mode === 'ksd') {
        await this.setupKsd(content);
      } else {
        this.mode = 'film';
        this.manifest = content;
        this.frames = content.frames || [];
        this.bgImg.style.visibility = 'hidden';
        this.portraitBox.hidden = true;
        this.filmImg.hidden = true;
        this.filmCanvas.hidden = false;
        this.filmFirstRealIndex = firstRealFilmFrameIndex(this.frames);
        this.filmDefaultFilms = firstUsableFilmUrls(this.frames);
      }
      this.setStatus('');
    } else if (data && Array.isArray(data.frames)) {
      this.mode = 'ks';
      this.data = data;
      this.frames = data.frames;
      this.urls = data.urls || [];
      this.audio = data.audio || [];
      this.ksInitialBgUrl = firstUsableBgUrl(this.urls, this.frames);
      this.ksFirstRealBgIndex = firstRealBgFrameIndex(this.urls, this.frames);
    } else {
      throw new Error('不支持的剧本数据格式。');
    }

    this.maxPage = Math.max(0, this.frames.length - 1);
    this.page = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey || '') || 'null');
      if (saved && Number.isInteger(saved.page) && saved.page >= 0 && saved.page <= this.maxPage) this.page = saved.page;
    } catch { /* ignore saved position */ }

    this.jumpSelect.replaceChildren();
    for (let i = 0; i <= this.maxPage; i++) {
      const st = this.frames[i] || {};
      const opt = document.createElement('option');
      opt.value = String(i);
      const preview = String(st.text || '').replace(/\s+/g, ' ').slice(0, 20);
      opt.textContent = `#${i + 1} ${preview || (st.name ? st.name : '（演出）')}`;
      this.jumpSelect.append(opt);
    }

    this.fitStage();
    this.renderFrame(true);
    this.host.focus({ preventScroll: true });
  }

  async setupKsd(bundle: any) {
    this.mode = 'ksd';
    this.bundle = bundle;
    this.frames = bundle.steps || [];
    this.bgImg.style.visibility = 'hidden';
    this.portraitBox.hidden = true;
    this.filmImg.hidden = true;
    this.filmCanvas.hidden = true;
    this.pixiBox.hidden = false;

    const assetIds = new Set<number>();
    for (const st of this.frames) {
      for (const sp of st.spines || []) {
        if (sp?.assetId >= 0 && bundle.spines?.[String(sp.assetId)]) assetIds.add(sp.assetId);
      }
    }
    const ids = [...assetIds];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      this.setStatus(`正在解码动态 CG 模型与纹理（${i + 1}/${ids.length}）…`);
      const info = bundle.spines[String(id)];
      const loaded = await acquireSpineModel(info.json, info.atlas, rel => this.assetUrl(rel));
      if (this.destroyed) { loaded.release(); return; }
      this.modelCache.set(id, loaded);
    }

    if (!this.app) {
      this.app = new PIXI.Application({
        width: LOGICAL_W,
        height: LOGICAL_H,
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        autoDensity: true,
        antialias: true,
        backgroundColor: 0x0a0a10,
        autoStart: false
      });
      this.app.ticker.stop();
      this.app.stage.sortableChildren = true;
      const view = this.app.view as HTMLCanvasElement;
      view.classList.add('kp-pixi-canvas');
      this.pixiBox.replaceChildren(view);
    }
    this.startKsdLoop();
  }

  startKsdLoop() {
    if (this.rafId !== null) return;
    this.lastTick = performance.now();
    const loop = (now: number) => {
      if (this.destroyed || this.mode !== 'ksd' || !this.app) { this.rafId = null; return; }
      const dt = Math.min(0.06, Math.max(0, (now - this.lastTick) / 1000));
      this.lastTick = now;
      for (const item of this.activeSpines.values()) item.spine.update(dt);
      this.app.renderer.render(this.app.stage);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  restart() { this.goTo(0); }
  prev() { this.goTo(Math.max(0, this.page - 1)); }
  next() {
    if (this.page >= this.maxPage) { this.stopAuto(); return; }
    this.goTo(Math.min(this.maxPage, this.page + 1));
  }

  goTo(target: number) {
    if (!this.frames.length) return;
    this.page = Math.max(0, Math.min(this.maxPage, target));
    this.renderFrame(false);
  }

  toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoBtn.textContent = this.autoPlay ? '停止自动' : '自动播放';
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.autoPlay) this.scheduleAuto();
  }

  stopAuto() {
    if (!this.autoPlay) return;
    this.autoPlay = false;
    this.autoBtn.textContent = '自动播放';
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  scheduleAuto(delayMs = 3200) {
    if (!this.autoPlay) return;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = setTimeout(() => {
      if (this.page < this.maxPage) this.next();
      else this.stopAuto();
    }, delayMs);
  }

  savePosition() {
    try {
      if (this.options.positionKey) localStorage.setItem(this.options.positionKey, JSON.stringify({ page: this.page }));
    } catch { /* quota */ }
  }

  updateDialogue(name: string, rawText: string) {
    const clean = String(rawText || '').replace(/\[r\]/g, '\n').replace(/\r\n?/g, '\n').trim();
    this.speaker.textContent = name || '';
    this.speaker.hidden = !name;
    this.text.textContent = clean;
    if (name || clean) {
      if (this.history[this.history.length - 1]?.page !== this.page) {
        this.history.push({ page: this.page, name: name || '', text: clean });
        if (this.history.length > 300) this.history.shift();
      }
    }
    this.positionEl.textContent = `${this.page + 1} / ${this.frames.length}`;
    this.jumpSelect.value = String(this.page);
    this.savePosition();
    if (!this.logPanel.hidden) this.renderLog();
  }

  renderLog() {
    this.logPanel.replaceChildren();
    for (const item of this.history.slice(-120)) {
      const row = el('div', 'kp-log-row');
      if (item.name) row.append(el('strong', '', item.name), document.createTextNode('：'));
      row.append(document.createTextNode(item.text));
      this.logPanel.append(row);
    }
    this.logPanel.scrollTop = this.logPanel.scrollHeight;
  }

  setBgmCdn(cdnUrl: string) {
    if (cdnUrl === this.currentBgmCdn) return;
    this.currentBgmCdn = cdnUrl;
    const token = ++this.bgmCdnToken;
    if (!cdnUrl) {
      this.bgmAudio.pause();
      this.bgmKey = '';
      this.bgmBadge.hidden = true;
      return;
    }
    this.resolveCdn(cdnUrl).then(src => {
      if (token !== this.bgmCdnToken || this.destroyed || !src) return;
      this.bgmKey = cdnUrl;
      this.bgmAudio.src = src;
      this.bgmAudio.play().catch(() => {});
      this.bgmBadge.textContent = '♪ BGM 播放中';
      this.bgmBadge.hidden = false;
    });
  }

  setBgmLocal(rel: string | null) {
    if (!rel) {
      if (this.bgmKey) { this.bgmKey = ''; this.bgmAudio.pause(); this.bgmBadge.hidden = true; }
      this.currentBgmCdn = '';
      return;
    }
    if (rel === this.bgmKey) return;
    this.bgmKey = rel;
    this.currentBgmCdn = '';
    this.bgmAudio.src = this.assetUrl(rel);
    this.bgmAudio.play().catch(() => {});
    this.bgmBadge.textContent = '♪ BGM 播放中';
    this.bgmBadge.hidden = false;
  }

  playVoiceUrl(url: string | null) {
    this.voiceAudio.pause();
    this.currentVoiceSrc = '';
    this.voiceBtn.hidden = true;
    if (!url) return;
    this.currentVoiceSrc = url;
    this.voiceBtn.hidden = false;
    this.voiceAudio.src = url;
    this.voiceAudio.play().catch(() => {});
  }

  clearFilmTimer() {
    if (this.filmTimer) { clearInterval(this.filmTimer); this.filmTimer = null; }
  }

  renderFrame(initial: boolean) {
    if (this.destroyed || !this.frames.length) return;
    if (this.mode !== 'film') this.clearFilmTimer();
    this.renderToken++;
    const f = this.frames[this.page] || {};
    if (this.mode === 'ks') this.renderKs(f, initial);
    else if (this.mode === 'film') this.renderFilm(f);
    else this.renderKsd(f);

    if (this.autoPlay) {
      const ms = this.mode === 'film' && f.stayMs ? Math.max(2200, Number(f.stayMs) + 1200) : 3200;
      this.scheduleAuto(ms);
    }
  }

  renderKs(f: any, initial: boolean) {
    this.filmImg.hidden = true;
    this.filmCanvas.hidden = true;
    this.pixiBox.hidden = true;
    this.bgImg.style.visibility = 'visible';
    this.portraitBox.hidden = false;
    this.updateDialogue(f.name, f.text);

    // BGM (audio index pool, persistent)
    const bgmUrl = typeof f.bgm === 'number' && f.bgm >= 0 ? this.audio[f.bgm] : '';
    this.setBgmCdn(bgmUrl || '');

    // Background (opening fade/black frames get first real background dimmed underneath)
    const token = this.renderToken;
    const rawBgUrl = typeof f.bg === 'number' && f.bg >= 0 ? this.urls[f.bg] : '';
    const bgc = typeof f.bgc === 'string' ? f.bgc.toLowerCase() : '';
    const missingBg = !rawBgUrl || isBlackBgUrl(rawBgUrl) || bgc === '#000' || bgc === '#000000';
    const useFallbackBg = missingBg && this.page < this.ksFirstRealBgIndex && Boolean(this.ksInitialBgUrl);
    const bgUrl = useFallbackBg ? this.ksInitialBgUrl : rawBgUrl;
    this.bgImg.style.opacity = useFallbackBg ? '0.55' : '1';
    if (bgUrl) {
      this.resolveCdn(bgUrl).then(src => {
        if (token !== this.renderToken || this.destroyed) return;
        if (this.bgImg.dataset.src !== bgUrl) {
          this.bgImg.dataset.src = bgUrl;
          this.bgImg.src = src;
        }
      });
    } else if (this.bgImg.dataset.src !== '') {
      this.bgImg.dataset.src = '';
      this.bgImg.removeAttribute('src');
    }
    this.stage.style.backgroundColor = f.bgc && /^#[0-9a-f]{3,8}$/i.test(f.bgc) ? f.bgc : '#0a0a12';

    // Standing portraits
    const imgIndices: number[] = Array.isArray(f.imgs) ? f.imgs.filter((i: number) => typeof i === 'number' && i >= 0 && this.urls[i]) : [];
    const targetCdns = imgIndices.map(i => this.urls[i]);
    const existing = new Map<string, HTMLImageElement>();
    for (const child of Array.from(this.portraitBox.children) as HTMLImageElement[]) {
      if (child.dataset && targetCdns.includes(child.dataset.cdn || '')) existing.set(child.dataset.cdn!, child);
      else child.remove();
    }
    const nodes: HTMLImageElement[] = [];
    for (const cdn of targetCdns) {
      let node = existing.get(cdn);
      if (!node) {
        node = el('img', 'kp-portrait');
        node.alt = '';
        node.dataset.cdn = cdn;
        node.dataset.ready = '0';
        this.resolveCdn(cdn).then(src => {
          if (this.destroyed || !node || !node.isConnected) return;
          node.src = src;
          node.dataset.ready = '1';
          node.style.opacity = '1';
        });
      }
      node.style.opacity = node.dataset.ready === '1' || node.src ? '1' : '0';
      nodes.push(node);
    }
    nodes.forEach((node, idx) => { this.portraitBox.append(node); this.placePortrait(node, idx, nodes.length); });

    if (f.quake && !initial) {
      this.stage.classList.remove('kp-quake');
      void this.stage.offsetWidth;
      this.stage.classList.add('kp-quake');
      if (this.quakeTimer) clearTimeout(this.quakeTimer);
      this.quakeTimer = setTimeout(() => this.stage.classList.remove('kp-quake'), 500);
    }

    const voiceCdn = typeof f.voice === 'number' && f.voice >= 0 ? this.audio[f.voice] : '';
    this.playVoiceUrl('');
    if (voiceCdn) {
      const vtoken = this.renderToken;
      this.resolveCdn(voiceCdn).then(src => {
        if (vtoken !== this.renderToken || this.destroyed) return;
        this.playVoiceUrl(src);
      });
    }
  }

  placePortrait(node: HTMLImageElement, idx: number, count: number) {
    const positions: number[] =
      count === 1 ? [50]
      : count === 2 ? [30, 70]
      : count === 3 ? [18, 50, 82]
      : count === 4 ? [14, 38, 62, 86]
      : [];
    let left: number;
    if (positions.length) left = positions[idx] ?? 50;
    else left = count > 0 ? (10 + (80 * idx) / Math.max(1, count - 1)) : 50;
    const width = count === 1 ? 68 : count === 2 ? 54 : count === 3 ? 48 : count === 4 ? 42 : 38;
    node.style.left = `${left}%`;
    node.style.width = `${width}%`;
  }

  loadFilmImage(src: string, cdnUrl: string): Promise<HTMLImageElement> {
    let p = this.filmImageCache.get(src);
    if (!p) {
      p = new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => {
          if (cdnUrl && cdnUrl !== src) {
            const retry = new Image();
            retry.onload = () => resolve(retry);
            retry.onerror = () => reject(new Error('film image failed'));
            retry.src = cdnUrl;
            return;
          }
          reject(new Error('film image failed'));
        };
        img.src = src;
      });
      // Keep only successes cached so a transient network failure can retry later.
      p.catch(() => { if (this.filmImageCache.get(src) === p) this.filmImageCache.delete(src); });
      this.filmImageCache.set(src, p);
    }
    return p;
  }

  drawFilmFrame() {
    const ctx = this.filmCtx;
    if (!ctx || this.destroyed) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, LOGICAL_W, LOGICAL_H);
    const item = this.filmPlaylist[this.filmFrameIndex];
    if (!item || !item.img.naturalWidth) {
      if (!this.filmPlaylist.length) {
        ctx.fillStyle = '#9ca3af';
        ctx.font = '20px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('画面资源加载中…', LOGICAL_W / 2, LOGICAL_H / 2);
      }
      return;
    }
    const iw = item.img.naturalWidth;
    const scale = Math.min(LOGICAL_W / iw, LOGICAL_H / item.sh);
    const dw = iw * scale;
    const dh = item.sh * scale;
    ctx.drawImage(item.img, 0, item.sy, iw, item.sh, (LOGICAL_W - dw) / 2, (LOGICAL_H - dh) / 2, dw, dh);
    if (this.filmVeil > 0) {
      ctx.fillStyle = `rgba(0,0,0,${this.filmVeil})`;
      ctx.fillRect(0, 0, LOGICAL_W, LOGICAL_H);
    }
  }

  async startFilmPlaylist(films: string[], fps: number, timerKey: string, veil: number) {
    const seq = ++this.filmSeq;
    this.filmTimerKey = timerKey;
    this.filmVeil = veil;
    const playlistSig = films.join('|');

    if (playlistSig === this.filmPlaylistSig && this.filmPlaylist.length) {
      this.drawFilmFrame();
      this.scheduleFilmTimer(fps);
      return;
    }

    if (!films.length) {
      this.filmPlaylistSig = '';
      this.filmPlaylist = [];
      this.clearFilmTimer();
      this.drawFilmFrame();
      return;
    }

    try {
      const srcs = await Promise.all(films.map(u => this.resolveCdn(u)));
      const images = await Promise.all(srcs.map((s, i) => this.loadFilmImage(s, films[i])));
      if (seq !== this.filmSeq || this.destroyed || this.mode !== 'film') return;

      const slices: FilmSlice[] = [];
      for (const img of images) {
        const plan = planFilmSlices(img.naturalWidth, img.naturalHeight);
        for (let k = 0; k < plan.count; k++) {
          slices.push({ img, sy: Math.round(k * plan.frameHeight), sh: Math.round(plan.frameHeight) });
        }
      }
      this.filmPlaylist = slices;
      this.filmPlaylistSig = playlistSig;
      this.filmFrameIndex = 0;
      this.drawFilmFrame();
    } catch {
      if (seq !== this.filmSeq || this.destroyed) return;
      this.filmPlaylist = [];
      const ctx = this.filmCtx;
      if (ctx) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, LOGICAL_W, LOGICAL_H);
        ctx.fillStyle = '#fca5a5';
        ctx.font = '18px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('CG 图片加载失败，请点击下一句继续', LOGICAL_W / 2, LOGICAL_H / 2);
      }
      return;
    }

    this.scheduleFilmTimer(fps);
  }

  scheduleFilmTimer(fps: number) {
    this.clearFilmTimer();
    if (this.filmPlaylist.length <= 1) return;
    if (!this.filmLoop && this.filmFrameIndex >= this.filmPlaylist.length - 1) return;
    const intervalMs = Math.max(30, Math.round(1000 / fps));
    this.filmTimer = setInterval(() => {
      if (this.destroyed || this.mode !== 'film') { this.clearFilmTimer(); return; }
      if (this.filmFrameIndex + 1 < this.filmPlaylist.length) {
        this.filmFrameIndex++;
      } else if (this.filmLoop) {
        this.filmFrameIndex = 0;
      } else {
        this.clearFilmTimer();
        return;
      }
      this.drawFilmFrame();
    }, intervalMs);
  }

  renderFilm(f: any) {
    this.bgImg.style.visibility = 'hidden';
    this.portraitBox.hidden = true;
    this.pixiBox.hidden = true;
    this.filmImg.hidden = true;
    this.filmCanvas.hidden = false;
    this.updateDialogue(f.name, f.text);

    this.setBgmCdn(f.bgm || '');
    this.playVoiceUrl('');
    if (f.voice) {
      const vtoken = this.renderToken;
      this.resolveCdn(f.voice).then(src => {
        if (this.destroyed || !src || vtoken !== this.renderToken) return;
        this.playVoiceUrl(src);
      });
    }

    let films: string[] = Array.isArray(f.films) ? f.films.filter((u: unknown): u is string => typeof u === 'string' && Boolean(u)) : [];
    const isBlackPlaceholder = !films.length || films.every(u => isBlackFilmUrl(u));
    // Opening black.jpg prelude frames: show first real CG dimmed underneath instead of a black screen.
    const useFallback = isBlackPlaceholder && this.page < this.filmFirstRealIndex && this.filmDefaultFilms.length > 0;
    if (useFallback) films = this.filmDefaultFilms;
    this.filmVeil = useFallback ? 0.3 : 0;
    this.filmLoop = f.loop !== false;

    if (!films.length) {
      this.filmPlaylistSig = '';
      this.filmPlaylist = [];
      this.filmTimerKey = '';
      this.clearFilmTimer();
      this.drawFilmFrame();
      return;
    }

    const fps = Math.max(1, Math.min(30, Number(f.fps) || 8));
    const timerKey = `${films.join('|')}@${fps}:${useFallback ? 'dim' : 'full'}`;
    if (timerKey !== this.filmTimerKey) {
      void this.startFilmPlaylist(films, fps, timerKey, this.filmVeil);
    } else {
      this.drawFilmFrame();
    }
  }

  renderKsd(f: any) {
    if (!this.app) return;
    this.updateDialogue(f.name, f.text);
    this.setBgmLocal(f.bgm || null);
    this.playVoiceUrl(f.voice ? this.assetUrl(f.voice) : null);

    const stage = this.app.stage;
    const wanted = new Map<number, any>();
    for (const sp of f.spines || []) {
      if (!sp || !(sp.assetId >= 0) || !this.modelCache.has(sp.assetId)) continue;
      wanted.set(Number(sp.variableId), sp);
    }

    for (const [varId, active] of [...this.activeSpines.entries()]) {
      const next = wanted.get(varId);
      if (!next || next.assetId !== active.assetId) {
        stage.removeChild(active.spine);
        active.spine.destroy({ children: true, texture: false, baseTexture: false });
        this.activeSpines.delete(varId);
      }
    }

    const vps = this.bundle?.visualProps || {};
    for (const [varId, sp] of wanted) {
      let active = this.activeSpines.get(varId);
      if (!active) {
        const model = this.modelCache.get(sp.assetId)!;
        const spine = new Spine({ skeletonData: model.spineData, autoUpdate: false });
        spine.state.data.defaultMix = 0.12;
        spine.zIndex = 0;
        stage.addChild(spine);
        active = { variableId: varId, assetId: sp.assetId, spine, names: animationNamesOf(model.spineData), animSig: '', currentLoop: '', currentTrans: '' };
        this.activeSpines.set(varId, active);
      }

      const vp = vps[String(sp.vpId)] || {};
      const pos = Array.isArray(vp.position) ? vp.position : [480, 320];
      const sc = Array.isArray(vp.scale) ? vp.scale : [1, 1];
      active.spine.position.set(Number(pos[0] ?? 480), LOGICAL_H - Number(pos[1] ?? 320));
      active.spine.scale.set(Number(sc[0] || 1), Number(sc[1] || 1));
      active.spine.rotation = -(Number(vp.rotation) || 0) * Math.PI / 180;
      active.spine.alpha = Array.isArray(vp.color) && typeof vp.color[3] === 'number' ? vp.color[3] : 1;
      active.spine.zIndex = Number(vp.zIndex || 0);
      active.spine.visible = vp.isVisible !== false;

      const anim = sp.anim || {};
      const sig = JSON.stringify([anim.transitionAnimIndex, anim.loopAnimIndex]);
      if (active.animSig !== sig) {
        active.animSig = sig;
        const names = active.names;
        let loopIdx = Number(anim.loopAnimIndex ?? 0);
        if (!Number.isFinite(loopIdx) || loopIdx < 0) loopIdx = 0;
        let loopName = names[loopIdx] || '';
        if (loopName.includes('_to_') && names[loopIdx + 1]) loopName = names[loopIdx + 1];
        if (!loopName) loopName = names[0] || '';
        const tIdx = Number(anim.transitionAnimIndex ?? -1);
        const transName = tIdx >= 0 && names[tIdx] && names[tIdx] !== loopName ? names[tIdx] : '';

        try {
          if (transName && transName !== active.currentTrans) {
            active.spine.state.setAnimation(0, transName, false);
            if (loopName) active.spine.state.addAnimation(0, loopName, true, 0);
          } else if (loopName && (loopName !== active.currentLoop || !transName)) {
            if (active.spine.state.getCurrent(0)) active.spine.state.setAnimation(0, loopName, true);
            else active.spine.state.setAnimation(0, loopName, true);
          }
          active.currentLoop = loopName;
          active.currentTrans = transName;
          active.spine.update(0);
        } catch { /* ignore invalid animation index */ }
      }
    }
  }

  fail(error: any) {
    if (this.destroyed) return;
    this.setStatus(`播放出错：${error?.message || String(error)}`);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.resizeObserver?.disconnect();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.clearFilmTimer();
    this.filmSeq++;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    if (this.quakeTimer) clearTimeout(this.quakeTimer);
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }

    for (const item of this.activeSpines.values()) {
      item.spine.destroy({ children: true, texture: false, baseTexture: false });
    }
    this.activeSpines.clear();
    for (const model of this.modelCache.values()) model.release();
    this.modelCache.clear();
    if (this.app) {
      try { this.app.renderer.destroy(); } catch { /* ignore */ }
      try { (this.app.view as HTMLCanvasElement).remove(); } catch { /* ignore */ }
      this.app = null;
    }
    this.toolbar.destroy();
  }
}
