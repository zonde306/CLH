import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { GAME_WIDTH, GAME_HEIGHT, pageState, soundSubPath, voiceSubPath } from '../src/script-utils.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

interface SpritePart {
  key: string;
  type: string;
  x: number;
  y: number;
  atlas: string | null;
  order: number;
  item: HTMLCanvasElement | null;
}

interface CharaView {
  key: string;
  root: HTMLElement;
  layout: any[];
  frames: any;
  atlasImg: HTMLImageElement | null;
  parts: SpritePart[];
  built: boolean;
  badge?: HTMLElement;
}

const EMOTION_EMOJI: Record<string, string> = {
  paa: '💢', anger: '💢', anger2: '💢', kirakira: '✨', sweat: '💦',
  shock: '😱', donyori: '🌫️', love: '❤️', heart: '❤️', note: '♪', music: '♪', question: '？', mark: '！'
};

const ACTION_TYPES = ['bow', 'swing', 'jump', 'slideinL', 'slideinR', 'slideinD', 'attackD', 'attackL', 'attackR', 'avoid', 'vibe'];

export class ArtwhirlStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  destroyed = false;

  frame: HTMLElement;
  stage: HTMLElement;
  bgBox: HTMLElement;
  bgImg: HTMLImageElement;
  movieCanvas: HTMLCanvasElement;
  charaBox: HTMLElement;
  effectImg: HTMLImageElement;
  missingBadge: HTMLElement;
  bgmBadge: HTMLElement;

  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  voiceBtn: HTMLButtonElement;

  positionEl: HTMLElement;
  toolbar: StoryControls;
  autoBtn: HTMLButtonElement;
  logBtn: HTMLButtonElement;
  hideBtn: HTMLButtonElement;
  jumpSelect: HTMLSelectElement;

  backdropLog: HTMLDivElement;
  history: { page: number; name: string; text: string }[] = [];

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;
  bgmKey = '';

  script: any = null;
  maxPage = 0;
  page = 0;
  currentBg = '';
  movieTimer: ReturnType<typeof setInterval> | null = null;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  waitTimer: ReturnType<typeof setTimeout> | null = null;
  actionTimer: ReturnType<typeof setTimeout> | null = null;
  autoPlay = false;
  charaViews = new Map<string, CharaView>();
  resizeObserver: ResizeObserver | null = null;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    host.classList.add('aw-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'artwhirl_r 剧情，点击画面或按空格继续');

    this.frame = el('div', 'aw-frame');
    this.stage = el('div', 'aw-stage');

    this.bgBox = el('div', 'aw-bg');
    this.bgImg = el('img', 'aw-bg-img');
    this.bgImg.alt = '';
    this.movieCanvas = el('canvas', 'aw-movie-canvas');
    this.movieCanvas.width = GAME_WIDTH;
    this.movieCanvas.height = GAME_HEIGHT;
    this.movieCanvas.hidden = true;
    this.bgBox.append(this.bgImg, this.movieCanvas);

    this.charaBox = el('div', 'aw-charas');
    this.effectImg = el('img', 'aw-effect');
    this.effectImg.alt = '';
    this.effectImg.hidden = true;
    this.missingBadge = el('div', 'aw-missing', '图片资源尚未下载（可在角色页点击「剧情」下载素材）');
    this.missingBadge.hidden = true;
    this.bgmBadge = el('div', 'aw-bgm-badge');
    this.bgmBadge.hidden = true;

    this.dialogue = el('div', 'aw-dialogue');
    this.speaker = el('div', 'aw-speaker');
    this.text = el('div', 'aw-text');
    this.voiceBtn = el('button', 'aw-voice-btn', '♪ 重播语音');
    this.voiceBtn.type = 'button';
    this.voiceBtn.hidden = true;
    this.voiceBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.playVoice(true);
    }, { signal: this.events.signal });
    this.dialogue.append(this.speaker, this.text, this.voiceBtn);

    this.stage.append(this.bgBox, this.charaBox, this.effectImg, this.missingBadge, this.bgmBadge, this.dialogue);
    this.frame.append(this.stage);

    this.positionEl = el('span', 'aw-position', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'aw-controls', position: this.positionEl, onError: error => this.fail(error) });
    for (const btn of [this.toolbar.previous, this.toolbar.next, this.toolbar.restart]) {
      btn.disabled = false;
    }
    this.toolbar.restart.textContent = '从头播放';

    this.autoBtn = el('button', 'secondary-button', '自动播放');
    this.autoBtn.type = 'button';
    this.autoBtn.addEventListener('click', () => this.toggleAuto(), { signal: this.events.signal });
    this.logBtn = el('button', 'secondary-button', '回看');
    this.logBtn.type = 'button';
    this.logBtn.addEventListener('click', () => this.showLog(), { signal: this.events.signal });
    this.hideBtn = el('button', 'secondary-button', '隐藏文本');
    this.hideBtn.type = 'button';
    this.hideBtn.addEventListener('click', () => {
      const hidden = this.dialogue.classList.toggle('aw-hidden-box');
      this.hideBtn.textContent = hidden ? '显示文本' : '隐藏文本';
    }, { signal: this.events.signal });
    this.jumpSelect = el('select', 'aw-jump-select') as HTMLSelectElement;
    this.jumpSelect.setAttribute('aria-label', '跳转到指定页');
    this.jumpSelect.addEventListener('change', () => {
      const target = Number(this.jumpSelect.value);
      if (Number.isInteger(target) && target >= 0 && target <= this.maxPage) this.goTo(target);
    }, { signal: this.events.signal });

    const nav = this.toolbar.element.querySelector('.story-controls-navigation');
    if (nav) nav.append(this.autoBtn, this.logBtn, this.jumpSelect, this.hideBtn);

    this.backdropLog = el('div', 'aw-log-panel');
    this.backdropLog.hidden = true;
    this.frame.append(this.backdropLog);

    host.replaceChildren(this.frame, this.toolbar.element);

    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.4;
    this.seAudio = new Audio();
    this.seAudio.volume = 0.5;

    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,a,select')) return;
      this.step(1);
    }, { signal: this.events.signal });
    host.addEventListener('keydown', event => {
      if ((event.target as HTMLElement)?.closest('button,select,input,textarea')) return;
      if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.step(1); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
      else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
    }, { signal: this.events.signal });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.fitStage());
      this.resizeObserver.observe(this.frame);
    }
  }

  fitStage() {
    const width = this.frame.clientWidth || 1280;
    const scale = Math.min(width / GAME_WIDTH, 1);
    this.frame.style.height = `${Math.round(GAME_HEIGHT * scale)}px`;
    this.stage.style.transform = `scale(${scale})`;
  }

  assetUrl(localRel: string): string {
    return this.options.asset ? this.options.asset(localRel) : localRel;
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.dic) || !Array.isArray(data.texts)) {
      throw new Error('artwhirl_r 剧本文件格式无效（缺少 dic/texts）。');
    }
    this.script = data;
    this.maxPage = Math.max(0, data.texts.length - 1);
    this.page = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey || '') || 'null');
      if (saved && Number.isInteger(saved.page) && saved.page >= 0 && saved.page <= this.maxPage) this.page = saved.page;
    } catch {
      // 本地进度损坏时从头播放
    }

    this.jumpSelect.replaceChildren();
    for (let i = 0; i <= this.maxPage; i++) {
      const st = pageState(data, i);
      const opt = document.createElement('option');
      opt.value = String(i);
      let label = '（演出）';
      if (st.text) label = st.text.replace(/\s+/g, ' ').slice(0, 18);
      else if (st.bg) label = '（画面演出）';
      opt.textContent = `#${i + 1} ${label}`;
      this.jumpSelect.append(opt);
    }

    // 预加载本剧出场角色的 layout / atlas.json / atlas.png（失败则跳过该立绘）
    const keys: string[] = Array.isArray(data.chara_keys) ? data.chara_keys : [];
    await Promise.all(keys.map(async key => {
      if (!/^[A-Za-z0-9_]+$/.test(key)) return;
      try {
        const [layoutRes, atlasRes] = await Promise.all([
          fetch(this.assetUrl(`res/chara/${key}/layout.json`)),
          fetch(this.assetUrl(`res/chara/${key}/atlas.json`))
        ]);
        const layout = layoutRes.ok ? await layoutRes.json() : null;
        const atlasJson = atlasRes.ok ? await atlasRes.json() : null;
        if (!Array.isArray(layout)) return;
        const view: CharaView = {
          key, root: el('div', 'aw-chara'), layout, frames: {}, atlasImg: null, parts: [], built: false
        };
        for (const f of Array.isArray(atlasJson?.frames) ? atlasJson.frames : []) {
          if (f?.filename) view.frames[f.filename] = f;
        }
        this.charaViews.set(key, view);
      } catch {
        // 立绘资源未下载时跳过立绘层，不影响文本阅读
      }
    }));

    this.fitStage();
    this.renderPage(true);
    this.host.focus({ preventScroll: true });
  }

  restart() {
    this.goTo(0);
  }

  step(delta: number) {
    const next = Math.max(0, Math.min(this.maxPage, this.page + delta));
    if (next === this.page && delta > 0) {
      this.stopAuto();
      return;
    }
    let dir = 0;
    if (delta > 0) dir = 1;
    else if (delta < 0) dir = -1;
    this.goTo(next, dir);
  }

  goTo(page: number, dir = 0) {
    this.page = page;
    this.renderPage(false, dir);
  }

  savePosition() {
    try {
      if (this.options.positionKey) localStorage.setItem(this.options.positionKey, JSON.stringify({ page: this.page }));
    } catch {
      // 忽略存储配额错误
    }
  }

  renderPage(initial: boolean, dir = 0) {
    if (!this.script || this.destroyed) return;
    this.clearWaitTimer();
    const st = pageState(this.script, this.page);
    this.jumpSelect.value = String(this.page);
    this.positionEl.textContent = `${this.page + 1} / ${this.maxPage + 1}`;
    this.savePosition();

    // BGM
    const bgmSub = st.bgm ? soundSubPath(st.bgm) : '';
    const bgmLocal = bgmSub ? `res/${bgmSub}` : '';
    if (bgmLocal !== this.bgmKey) {
      this.bgmKey = bgmLocal;
      this.bgmAudio.pause();
      if (bgmLocal) {
        this.bgmAudio.src = this.assetUrl(bgmLocal);
        this.bgmBadge.textContent = `BGM：${st.bgm}`;
        this.bgmBadge.hidden = false;
        this.bgmAudio.play().catch(() => { /* 首次交互前浏览器可能拦截自动播放 */ });
      } else {
        this.bgmBadge.hidden = true;
      }
    }

    // 背景与动画图（@N.jpg 序列帧切图）
    this.applyBg(st.bg, st.bgTransition, initial);

    // 立绘与动作/情绪演出
    this.renderCharas(st.charas, st.action, st.emotion);

    // 画面特效图
    const effectName = typeof st.effect === 'string' ? st.effect : '';
    if (effectName && /\.(png|jpg)$/i.test(effectName)) {
      this.effectImg.src = this.assetUrl(`res/${effectName}`);
      this.effectImg.hidden = false;
    } else {
      this.effectImg.hidden = true;
      this.effectImg.removeAttribute('src');
    }

    // 文本与立绘色
    this.speaker.textContent = st.name || '';
    this.speaker.hidden = !st.name;
    this.text.textContent = st.text || '';
    if (st.color && /^#[0-9a-f]{3,8}$/i.test(st.color)) {
      this.speaker.style.color = st.color;
      this.text.style.color = st.color;
    } else {
      this.speaker.style.color = '';
      this.text.style.color = '#ffffff';
    }

    if (st.text || st.name) {
      if (this.history[this.history.length - 1]?.page !== this.page) {
        this.history.push({ page: this.page, name: st.name, text: st.text });
        if (this.history.length > 200) this.history.shift();
      }
    }

    // 语音与音效
    if (st.voice) {
      this.voiceBtn.hidden = false;
      this.voiceBtn.dataset.voice = st.voice;
      this.playVoice(false);
    } else {
      this.voiceBtn.hidden = true;
      this.voiceAudio.pause();
    }
    if (st.se && typeof st.se === 'string' && /\.mp3$/i.test(st.se)) {
      const seSub = soundSubPath(st.se.replace(/^res\//, ''));
      if (seSub) {
        this.seAudio.src = this.assetUrl(`res/${seSub}`);
        this.seAudio.play().catch(() => {});
      }
    }

    // 官方 waits 语义：>0 定时自动翻页；0 在向前推进时演出完立即翻页；-2 手动/自动模式翻页
    if (st.wait > 0 && this.page < this.maxPage) {
      this.waitTimer = setTimeout(() => { if (!this.destroyed) this.step(1); }, st.wait);
    } else if (st.wait === 0 && dir > 0 && this.page < this.maxPage) {
      this.waitTimer = setTimeout(() => { if (!this.destroyed) this.step(1); }, 900);
    } else if (this.autoPlay) {
      this.scheduleAuto();
    }
  }

  clearWaitTimer() {
    if (this.waitTimer) { clearTimeout(this.waitTimer); this.waitTimer = null; }
  }

  applyBg(bg: string | null, transition: string | null, initial: boolean) {
    if (bg === this.currentBg && !initial) return;
    this.currentBg = bg || '';
    if (this.movieTimer) { clearInterval(this.movieTimer); this.movieTimer = null; }

    const applyTransition = () => {
      if (!initial && (transition === 'f' || transition === 'c' || transition === 's')) {
        this.bgBox.classList.remove('aw-fade-in');
        void this.bgBox.offsetWidth;
        this.bgBox.classList.add('aw-fade-in');
      }
    };

    if (!bg) {
      this.bgImg.hidden = true;
      this.bgImg.removeAttribute('src');
      this.movieCanvas.hidden = true;
      this.missingBadge.hidden = true;
      return;
    }
    const local = this.assetUrl(`res/${bg}`);
    const movieMatch = bg.match(/@(\d+)\.jpg$/i);
    if (movieMatch) {
      // 序列帧切图（1280x720 每格）
      const img = new Image();
      img.onload = () => {
        if (this.destroyed || this.currentBg !== bg) return;
        const frameCount = Number(movieMatch[1]) || 1;
        const cols = Math.max(1, Math.floor(img.naturalWidth / GAME_WIDTH));
        const ctx = this.movieCanvas.getContext('2d');
        if (!ctx) return;
        this.bgImg.hidden = true;
        this.movieCanvas.hidden = false;
        this.missingBadge.hidden = true;
        const loop = /[^14]@/.test(bg);
        let frame = 0;
        const draw = () => {
          if (this.destroyed || this.currentBg !== bg) { if (this.movieTimer) clearInterval(this.movieTimer); return; }
          ctx.clearRect(0, 0, GAME_WIDTH, GAME_HEIGHT);
          ctx.drawImage(img, (frame % cols) * GAME_WIDTH, Math.floor(frame / cols) * GAME_HEIGHT, GAME_WIDTH, GAME_HEIGHT, 0, 0, GAME_WIDTH, GAME_HEIGHT);
        };
        draw();
        this.movieTimer = setInterval(() => {
          frame++;
          if (frame >= frameCount) {
            if (loop) frame = 0;
            else { frame = frameCount - 1; draw(); if (this.movieTimer) clearInterval(this.movieTimer); this.movieTimer = null; return; }
          }
          draw();
        }, 33); // 官方 Const.FPS.MOVIE = 30
        applyTransition();
      };
      img.onerror = () => {
        if (this.currentBg !== bg) return;
        this.bgImg.hidden = true;
        this.movieCanvas.hidden = true;
        this.missingBadge.hidden = false;
      };
      img.src = local;
      return;
    }

    this.movieCanvas.hidden = true;
    this.bgImg.hidden = false;
    this.bgImg.onload = () => { this.missingBadge.hidden = true; applyTransition(); };
    this.bgImg.onerror = () => { if (this.currentBg === bg) this.missingBadge.hidden = false; };
    this.bgImg.src = local;
  }

  async ensureCharaBuilt(view: CharaView) {
    if (view.built) return;
    view.built = true;
    if (!view.atlasImg) {
      view.atlasImg = await new Promise<HTMLImageElement | null>(resolve => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = this.assetUrl(`res/chara/${view.key}/atlas.png`);
      });
    }
    const prefix = `${view.key}_`;
    const partDefs = view.layout.map((item: any, index: number) => {
      if (!item || typeof item.key !== 'string' || !item.key.startsWith(prefix) || item.type === 'group' && !item.key.includes('_body')) return null;
      return { item, order: index, short: item.key.slice(prefix.length) };
    }).filter(Boolean) as { item: any; order: number; short: string }[];

    for (const def of partDefs) {
      const short = def.short;
      const isBody = short.startsWith('body');
      if (!isBody && !['h'].includes(short) && !/^[ber]/.test(short)) continue;
      if (short === 'center') continue;
      const canvas = el('canvas', 'aw-part');
      canvas.dataset.part = short;
      canvas.hidden = true;
      const part: SpritePart = { key: short, type: def.item.type, x: def.item.x, y: def.item.y, atlas: def.item.atlas, order: def.order, item: canvas };
      if (isBody) {
        const img = new Image();
        img.onload = () => {
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.style.width = `${img.naturalWidth}px`;
          canvas.style.height = `${img.naturalHeight}px`;
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.drawImage(img, 0, 0);
          if (!this.destroyed && this.script) this.renderCharas(pageState(this.script, this.page).charas);
        };
        img.src = this.assetUrl(`res/chara/${view.key}/${short}.png`);
      } else {
        const fr = view.frames[def.item.key];
        if (fr && view.atlasImg) {
          canvas.width = fr.frame.w;
          canvas.height = fr.frame.h;
          canvas.style.width = `${fr.frame.w}px`;
          canvas.style.height = `${fr.frame.h}px`;
          const ctx = canvas.getContext('2d');
          if (ctx && view.atlasImg) ctx.drawImage(view.atlasImg, fr.frame.x, fr.frame.y, fr.frame.w, fr.frame.h, 0, 0, fr.frame.w, fr.frame.h);
        } else {
          continue;
        }
      }
      view.root.append(canvas);
      view.parts.push(part);
    }
  }

  renderCharas(
    charas: { key: string; body: string; brow: string; eye: string; lip: string; h: boolean; pos: number }[],
    action?: { type: string; target?: { chara_id: string }[] } | null,
    emotion?: { type: string; target?: { chara_id: string }[] } | null
  ) {
    for (const view of this.charaViews.values()) {
      view.root.hidden = true;
      if (view.badge) view.badge.hidden = true;
    }

    for (const state of charas) {
      const view = this.charaViews.get(state.key);
      if (!view || !view.layout?.length) continue;
      if (!view.root.parentElement) {
        view.root.style.position = 'absolute';
        view.root.style.inset = '0';
        this.charaBox.append(view.root);
      }
      // 首次构建异步完成后再次触发当前页立绘刷新
      if (!view.built) {
        void this.ensureCharaBuilt(view).then(() => { if (!this.destroyed) this.renderCharas(charas); });
      }
      view.root.hidden = false;
      const centerItem = view.layout.find((it: any) => it && it.key.endsWith('_center')) || { x: GAME_WIDTH / 2, y: 0 };
      const groupX = Math.round(GAME_WIDTH * (typeof state.pos === 'number' ? state.pos : 0.5)) - Math.round(centerItem.x + 0.5);
      const groupY = -Math.round(centerItem.y);

      const wanted: Record<string, string> = { brow: state.brow || 'b', eye: state.eye || 'e', lip: state.lip || 'r', body: state.body || 'body00', blush: state.h ? 'h' : '' };
      for (const part of view.parts) {
        if (!part.item) continue;
        let show = false;
        if (part.key === wanted.body) show = true;
        else if (part.key === `b` || part.key === wanted.brow) show = part.key === wanted.brow;
        else if (part.key === 'e' || part.key === wanted.eye) show = part.key === wanted.eye;
        else if (part.key === 'r' || part.key === wanted.lip) show = part.key === wanted.lip;
        else if (part.key === 'h') show = Boolean(wanted.blush);
        part.item.hidden = !show;
        if (show) {
          part.item.style.left = `${groupX + part.x}px`;
          part.item.style.top = `${groupY + part.y}px`;
          part.item.style.transform = 'none';
        }
      }

      const targets = (list: any) => (Array.isArray(list) ? list.map((t: any) => String(t?.chara_id || '')) : []);
      if (action && ACTION_TYPES.includes(action.type) && targets(action.target).includes(state.key)) {
        for (const type of ACTION_TYPES) view.root.classList.remove(`aw-act-${type}`);
        void view.root.offsetWidth;
        view.root.classList.add(`aw-act-${action.type}`);
        if (this.actionTimer) clearTimeout(this.actionTimer);
        this.actionTimer = setTimeout(() => {
          for (const v of this.charaViews.values()) for (const type of ACTION_TYPES) v.root.classList.remove(`aw-act-${type}`);
        }, 1000);
      }
      if (emotion && targets(emotion.target).includes(state.key)) {
        if (!view.badge) {
          view.badge = el('div', 'aw-emotion-badge');
          view.root.append(view.badge);
        }
        view.badge.textContent = EMOTION_EMOJI[emotion.type] || '💭';
        view.badge.style.left = `${Math.round(GAME_WIDTH * (typeof state.pos === 'number' ? state.pos : 0.5))}px`;
        view.badge.style.top = `${Math.max(40, groupY + 120)}px`;
        view.badge.hidden = false;
        const badge = view.badge;
        setTimeout(() => { badge.hidden = true; }, 1800);
      }
    }
  }

  playVoice(force: boolean) {
    const voice = String(this.voiceBtn.dataset.voice || '');
    if (!voice || (!force && !this.voiceBtn.dataset.voice)) return;
    const sub = voiceSubPath(voice);
    if (!sub) return;
    this.voiceAudio.pause();
    this.voiceAudio.src = this.assetUrl(`res/${sub}`);
    this.voiceAudio.currentTime = 0;
    this.voiceAudio.play().catch(() => {});
  }

  toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoBtn.textContent = this.autoPlay ? '停止自动' : '自动播放';
    this.autoBtn.setAttribute('aria-pressed', String(this.autoPlay));
    if (this.autoPlay) this.scheduleAuto();
    else this.stopAutoTimer();
  }

  stopAuto() {
    this.autoPlay = false;
    this.autoBtn.textContent = '自动播放';
    this.autoBtn.setAttribute('aria-pressed', 'false');
    this.stopAutoTimer();
  }

  stopAutoTimer() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  scheduleAuto() {
    this.stopAutoTimer();
    this.autoTimer = setTimeout(() => {
      if (!this.autoPlay || this.destroyed) return;
      if (this.page >= this.maxPage) { this.stopAuto(); return; }
      if (this.voiceAudio.paused) {
        this.step(1);
        return;
      }
      const waitVoice = () => {
        if (!this.autoPlay || this.destroyed) return;
        if (this.voiceAudio.paused || this.voiceAudio.ended) this.step(1);
        else this.autoTimer = setTimeout(waitVoice, 400);
      };
      this.autoTimer = setTimeout(waitVoice, 400);
    }, 3200);
  }

  showLog() {
    if (!this.backdropLog.hidden) { this.backdropLog.hidden = true; return; }
    this.backdropLog.replaceChildren(el('div', 'aw-log-title', '剧情回看（最近 200 条）'));
    const list = el('div', 'aw-log-list');
    for (const item of this.history.slice().reverse()) {
      const row = el('div', 'aw-log-row');
      if (item.name) row.append(el('strong', '', item.name));
      row.append(el('p', '', item.text));
      list.append(row);
    }
    this.backdropLog.append(list);
    const close = el('button', 'secondary-button aw-log-close', '关闭回看');
    close.type = 'button';
    close.addEventListener('click', () => { this.backdropLog.hidden = true; });
    this.backdropLog.append(close);
    this.backdropLog.hidden = false;
  }

  fail(error: unknown) {
    const msg = el('p', 'note', `剧情播放出错：${(error as Error)?.message || String(error)}`);
    msg.setAttribute('role', 'alert');
    this.host.prepend(msg);
  }

  destroy() {
    this.destroyed = true;
    this.events.abort();
    this.stopAutoTimer();
    this.clearWaitTimer();
    if (this.actionTimer) clearTimeout(this.actionTimer);
    if (this.movieTimer) clearInterval(this.movieTimer);
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.seAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.seAudio.removeAttribute('src');
    this.resizeObserver?.disconnect();
    this.toolbar.destroy();
  }
}
