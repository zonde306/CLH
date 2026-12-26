import { Player as DragonBonesStage, libraryFileUrl, resolveMediaUrl } from './dragonbones.ts';
import type { AnyMap } from '../src/source.ts';

const BGM_LABELS: { [key: string]: string } = {
  bgm_zc: '通常 BGM（bgm_zc）',
  bgm01: '剧情 BGM（bgm01）',
  bgm_gj: '戦闘 BGM（bgm_gj）',
  bgm_battle: 'ボス戦 BGM（bgm_battle）',
  bgm_gj1: 'ギルド戦 BGM（bgm_gj1）',
  bgm_zhaocha: '召喚 BGM（bgm_zhaocha）',
  bgm_dadishu: '大祓 BGM（bgm_dadishu）',
  bgm_kongdaotaowang: '空島逃亡 BGM',
  yjws_bgm: '異界危機 BGM（yjws_bgm）',
};

export class StoryPlayer {
  host: HTMLElement;
  options: AnyMap;
  metadata: AnyMap;
  assetRoot: string;
  data: AnyMap = {};
  rows: AnyMap[] = [];
  index = 0;
  destroyed = false;
  rootEl!: HTMLDivElement;
  titleEl!: HTMLElement;
  bgImg!: HTMLImageElement;
  cgImg!: HTMLImageElement;
  figureImg!: HTMLImageElement;
  modelBox!: HTMLDivElement;
  videoEl!: HTMLVideoElement;
  videoCover!: HTMLDivElement;
  videoPlayBtn!: HTMLButtonElement;
  videoStatus!: HTMLDivElement;
  speakerEl!: HTMLElement;
  textEl!: HTMLElement;
  voiceBadge!: HTMLElement;
  choicesEl!: HTMLDivElement;
  scriptEl!: HTMLDivElement;
  prevBtn!: HTMLButtonElement;
  nextBtn!: HTMLButtonElement;
  autoBtn!: HTMLButtonElement;
  voiceBtn!: HTMLButtonElement;
  bgmSelect!: HTMLSelectElement;
  errorEl!: HTMLDivElement;
  modelStage: DragonBonesStage | null = null;
  modelStageRef = '';
  modelAnimHint = '';
  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  voiceEnabled = true;
  autoPlay = false;
  autoTimer = 0;
  bgToken = 0;
  cgToken = 0;
  figureToken = 0;
  voiceToken = 0;
  videoToken = 0;
  videoWantPlay = false;
  keyHandler: (e: KeyboardEvent) => void;

  constructor(host: HTMLElement, options: AnyMap = {}, metadata: AnyMap = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.assetRoot = String(options.assetRoot || '/games/seicone/library/').replace(/\/?$/, '/');
    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.25;
    this.keyHandler = e => {
      if (!this.host.isConnected || !this.host.querySelector('.sc-story')) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'VIDEO') return;
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); this.next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev(); }
    };
    window.addEventListener('keydown', this.keyHandler);
    this.buildDom();
  }

  buildDom(): void {
    this.rootEl = document.createElement('div');
    this.rootEl.className = 'sc-story';
    const head = document.createElement('div');
    head.className = 'sc-story-head';
    this.titleEl = document.createElement('div');
    this.titleEl.className = 'sc-story-title';
    const controls = document.createElement('div');
    controls.className = 'sc-story-controls';

    this.voiceBtn = document.createElement('button');
    this.voiceBtn.type = 'button';
    this.voiceBtn.textContent = '🔊 语音开';
    this.voiceBtn.addEventListener('click', () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceBtn.textContent = this.voiceEnabled ? '🔊 语音开' : '🔇 语音关';
      if (!this.voiceEnabled) { this.voiceAudio.pause(); } else this.playVoice();
    });
    this.autoBtn = document.createElement('button');
    this.autoBtn.type = 'button';
    this.autoBtn.textContent = '▶ 自动播放';
    this.autoBtn.addEventListener('click', () => {
      this.autoPlay = !this.autoPlay;
      this.autoBtn.textContent = this.autoPlay ? '⏸ 停止自动' : '▶ 自动播放';
      this.scheduleAuto();
    });
    const bgmWrap = document.createElement('label');
    bgmWrap.className = 'sc-story-bgm';
    bgmWrap.textContent = 'BGM ';
    this.bgmSelect = document.createElement('select');
    const noneOpt = document.createElement('option');
    noneOpt.value = ''; noneOpt.textContent = '关闭';
    this.bgmSelect.append(noneOpt);
    for (const [id, label] of Object.entries(BGM_LABELS)) {
      const o = document.createElement('option');
      o.value = id; o.textContent = label;
      this.bgmSelect.append(o);
    }
    this.bgmSelect.addEventListener('change', () => this.setBgm(this.bgmSelect.value));
    bgmWrap.append(this.bgmSelect);
    controls.append(this.voiceBtn, this.autoBtn, bgmWrap);
    head.append(this.titleEl, controls);

    const body = document.createElement('div');
    body.className = 'sc-story-body';
    const stageWrap = document.createElement('div');
    stageWrap.className = 'sc-story-stage';
    this.bgImg = document.createElement('img');
    this.bgImg.className = 'sc-story-bg';
    this.bgImg.alt = '';
    const stageShade = document.createElement('div');
    stageShade.className = 'sc-story-shade';
    this.cgImg = document.createElement('img');
    this.cgImg.className = 'sc-story-cg';
    this.cgImg.alt = '';
    this.cgImg.style.display = 'none';
    this.figureImg = document.createElement('img');
    this.figureImg.className = 'sc-story-figure';
    this.figureImg.alt = '';
    this.figureImg.style.display = 'none';
    this.modelBox = document.createElement('div');
    this.modelBox.className = 'sc-story-model';
    this.modelBox.style.display = 'none';

    this.videoEl = document.createElement('video');
    this.videoEl.className = 'sc-story-video';
    this.videoEl.controls = true;
    this.videoEl.playsInline = true;
    this.videoEl.preload = 'metadata';
    this.videoEl.style.display = 'none';
    this.videoCover = document.createElement('div');
    this.videoCover.className = 'sc-story-video-cover';
    this.videoCover.style.display = 'none';
    const vBox = document.createElement('div');
    vBox.className = 'sc-video-cover-box';
    this.videoPlayBtn = document.createElement('button');
    this.videoPlayBtn.type = 'button';
    this.videoPlayBtn.className = 'sc-video-play-btn';
    this.videoPlayBtn.dataset.testid = 'sc-story-video-play';
    this.videoPlayBtn.textContent = '▶ 播放视频';
    this.videoStatus = document.createElement('div');
    this.videoStatus.className = 'sc-video-status';
    vBox.append(this.videoPlayBtn, this.videoStatus);
    this.videoCover.append(vBox);
    this.videoCover.addEventListener('click', e => {
      e.stopPropagation();
      this.videoWantPlay = true;
      this.videoStatus.textContent = '正在准备视频，完成后自动播放…';
      void this.ensureStoryVideo(true);
    });
    this.videoEl.addEventListener('play', () => { this.videoCover.style.display = 'none'; });
    this.videoEl.addEventListener('pause', () => {
      if (this.destroyed) return;
      if (this.rows[this.index]?.video && this.videoEl.readyState >= 1) {
        this.videoCover.style.display = '';
        this.videoPlayBtn.textContent = this.videoEl.ended ? '↻ 重新播放' : '▶ 继续播放';
      }
    });
    this.videoEl.addEventListener('ended', () => { if (this.autoPlay && !this.destroyed) this.next(); });

    const dlg = document.createElement('div');
    dlg.className = 'sc-story-dlg';
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'sc-story-speaker';
    this.voiceBadge = document.createElement('span');
    this.voiceBadge.className = 'sc-story-voice-badge';
    this.speakerEl.append(this.voiceBadge);
    this.textEl = document.createElement('div');
    this.textEl.className = 'sc-story-text';
    dlg.append(this.speakerEl, this.textEl);
    dlg.addEventListener('click', () => this.next());

    this.choicesEl = document.createElement('div');
    this.choicesEl.className = 'sc-story-choices';

    const nav = document.createElement('div');
    nav.className = 'sc-story-nav';
    this.prevBtn = document.createElement('button');
    this.prevBtn.type = 'button'; this.prevBtn.textContent = '← 上一句';
    this.prevBtn.addEventListener('click', () => this.prev());
    const posLabel = document.createElement('span');
    posLabel.className = 'sc-story-pos';
    this.nextBtn = document.createElement('button');
    this.nextBtn.type = 'button'; this.nextBtn.textContent = '下一句 →';
    this.nextBtn.addEventListener('click', () => this.next());
    nav.append(this.prevBtn, posLabel, this.nextBtn);
    stageWrap.append(this.bgImg, stageShade, this.cgImg, this.figureImg, this.modelBox, this.videoEl, this.videoCover, this.choicesEl, dlg, nav);

    this.scriptEl = document.createElement('div');
    this.scriptEl.className = 'sc-script-list';
    body.append(stageWrap, this.scriptEl);
    this.errorEl = document.createElement('div');
    this.errorEl.className = 'sc-story-error';
    this.errorEl.hidden = true;
    this.rootEl.append(head, this.errorEl, body);
    this.host.replaceChildren(this.rootEl);
  }

  async load(data: AnyMap): Promise<void> {
    this.data = data || {};
    this.rows = Array.isArray(data?.dialogList) ? data.dialogList : [];
    this.titleEl.textContent = `${String(data?.title || this.metadata.title || '剧情')}（共 ${this.rows.length} 条）`;
    try {
      const saved = Number(localStorage.getItem(this.options.positionKey || '') || 0);
      if (Number.isInteger(saved) && saved >= 0 && saved < this.rows.length) this.index = saved;
    } catch { /* ignore storage */ }
    this.renderScriptList();
    const bgm = String(data?.bgm || 'bgm01');
    this.bgmSelect.value = bgm;
    this.renderRow();
    void this.setBgm(bgm);
  }

  renderScriptList(): void {
    this.scriptEl.replaceChildren();
    const frag = document.createDocumentFragment();
    this.rows.forEach((r, i) => {
      const item = document.createElement('div');
      item.className = `sc-script-item${i === this.index ? ' active' : ''}`;
      item.dataset.index = String(i);
      const speaker = document.createElement('div');
      speaker.className = 'sc-script-speaker';
      let badge = '';
      if (r.model) badge += ' [动态]';
      if (r.cg) badge += ' [CG]';
      if (r.video) badge += ' [视频]';
      speaker.textContent = `${i + 1}. ${r.name || (r.voice ? '语音' : '旁白')}${badge}`;
      const line = document.createElement('div');
      line.className = 'sc-script-line';
      line.textContent = String(r.text || '').slice(0, 70);
      item.append(speaker, line);
      item.addEventListener('click', () => {
        this.index = i;
        this.autoPlay = false;
        this.autoBtn.textContent = '▶ 自动播放';
        this.renderRow();
      });
      frag.append(item);
    });
    this.scriptEl.append(frag);
  }

  async setBgImage(key: string): Promise<void> {
    const token = ++this.bgToken;
    if (!key) { this.bgImg.style.display = 'none'; this.bgImg.removeAttribute('src'); return; }
    try {
      const res = await resolveMediaUrl(this.assetRoot, 'image', key);
      if (this.destroyed || token !== this.bgToken) return;
      this.bgImg.src = libraryFileUrl(this.assetRoot, res.file);
      this.bgImg.style.display = '';
    } catch { this.bgImg.style.display = 'none'; }
  }

  async setCg(key: string): Promise<void> {
    const token = ++this.cgToken;
    if (!key) { this.cgImg.style.display = 'none'; this.cgImg.removeAttribute('src'); return; }
    try {
      const res = await resolveMediaUrl(this.assetRoot, 'image', key);
      if (this.destroyed || token !== this.cgToken) return;
      this.cgImg.src = libraryFileUrl(this.assetRoot, res.file);
      this.cgImg.style.display = '';
    } catch { this.cgImg.style.display = 'none'; }
  }

  async setFigure(key: string): Promise<void> {
    const token = ++this.figureToken;
    if (!key) { this.figureImg.style.display = 'none'; this.figureImg.removeAttribute('src'); return; }
    try {
      const res = await resolveMediaUrl(this.assetRoot, 'image', key);
      if (this.destroyed || token !== this.figureToken) return;
      this.figureImg.src = libraryFileUrl(this.assetRoot, res.file);
      this.figureImg.style.display = '';
    } catch { this.figureImg.style.display = 'none'; }
  }

  async setModel(modelRef: string, animHint?: string): Promise<void> {
    if (!modelRef) {
      this.modelBox.style.display = 'none';
      if (this.modelStage) { this.modelStage.destroy(); this.modelStage = null; this.modelStageRef = ''; this.modelAnimHint = ''; }
      return;
    }
    this.modelBox.style.display = '';
    if (!this.modelStage || this.modelStageRef !== modelRef) {
      if (!this.modelStage) this.modelStage = new DragonBonesStage(this.modelBox);
      const stage = this.modelStage;
      this.modelStageRef = modelRef;
      this.modelAnimHint = animHint || '';
      try {
        await stage.load({ modelRef, kind: 'portrait', defaultAnimation: animHint || '' }, { assetRoot: this.assetRoot });
        if (this.destroyed || this.modelStage !== stage) return;
        const preferred = animHint && stage.allAnims.includes(animHint)
          ? animHint
          : (['stand', 'idle', 'wait', 'Normal', 'stand1'].find(a => stage.allAnims.includes(a)) || stage.allAnims[0]);
        if (preferred) stage.setAnimation(preferred);
      } catch { this.modelBox.style.display = 'none'; }
    } else if (animHint && animHint !== this.modelAnimHint) {
      this.modelAnimHint = animHint;
      if (this.modelStage.allAnims.includes(animHint)) this.modelStage.setAnimation(animHint);
    }
  }

  async ensureStoryVideo(autoplay: boolean): Promise<void> {
    const row = this.rows[this.index];
    const vKey = String(row?.video || '');
    if (!vKey || this.destroyed) return;
    const token = this.videoToken;
    const video = this.videoEl;
    try {
      if (video.dataset.scReadyFor !== vKey) {
        this.videoStatus.textContent = this.videoWantPlay ? '正在从 CDN 拉取 MP4，完成后自动播放…' : '正在从 CDN 拉取 MP4 视频（首次需下载缓存）…';
        const res = await resolveMediaUrl(this.assetRoot, 'video', vKey);
        if (this.destroyed || token !== this.videoToken) return;
        video.src = libraryFileUrl(this.assetRoot, res.file);
        video.dataset.scReadyFor = vKey;
        video.load();
      }
      this.videoPlayBtn.disabled = false;
      this.videoStatus.textContent = '视频已就绪，点击播放（带原生音量控制）';
      if (autoplay || this.videoWantPlay) {
        this.videoWantPlay = false;
        if (video.ended) video.currentTime = 0;
        await video.play().catch(() => { this.videoStatus.textContent = '点击「▶ 播放视频」按钮播放'; });
      }
    } catch (err) {
      if (this.destroyed || token !== this.videoToken) return;
      this.videoPlayBtn.disabled = false;
      this.videoStatus.textContent = `视频拉取失败：${err instanceof Error ? err.message : String(err)}（点击按钮重试）`;
    }
  }

  renderRow(): void {
    if (this.destroyed) return;
    if (!this.rows.length) { this.textEl.textContent = '本篇无文本内容。'; return; }
    this.index = ((this.index % this.rows.length) + this.rows.length) % this.rows.length;
    const row = this.rows[this.index];
    this.speakerEl.textContent = String(row.name || (row.voice ? '语音' : ''));
    this.speakerEl.append(this.voiceBadge);
    this.voiceBadge.textContent = row.voice ? ' 🔊 语音' : '';
    this.textEl.textContent = String(row.text || '');

    this.choicesEl.replaceChildren();
    if (Array.isArray(row.choices) && row.choices.length) {
      this.choicesEl.style.display = 'flex';
      for (const c of row.choices) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sc-choice-btn';
        b.textContent = String(c);
        b.addEventListener('click', e => { e.stopPropagation(); this.next(); });
        this.choicesEl.append(b);
      }
    } else { this.choicesEl.style.display = 'none'; }

    this.setBgImage(String(row.bg || this.data.bg || ''));
    const vKey = String(row.video || '');
    this.videoToken += 1;
    if (vKey) {
      this.setCg('');
      this.setFigure('');
      this.setModel('');
      this.videoEl.style.display = '';
      this.videoCover.style.display = '';
      this.videoWantPlay = true;
      void this.ensureStoryVideo(true);
    } else {
      this.videoWantPlay = false;
      this.videoEl.pause();
      this.videoEl.style.display = 'none';
      this.videoCover.style.display = 'none';
      this.videoEl.removeAttribute('src');
      delete this.videoEl.dataset.scReadyFor;
      this.setCg(String(row.cg || ''));
      this.setFigure(String(row.figure || ''));
      this.setModel(String(row.model || this.data.model || ''), row.anim ? String(row.anim) : undefined);
    }
    this.playVoice();

    const pos = this.host.querySelector('.sc-story-pos');
    if (pos) pos.textContent = `${this.index + 1} / ${this.rows.length}`;
    this.prevBtn.disabled = this.rows.length <= 1;
    this.nextBtn.disabled = this.rows.length <= 1;
    for (const el of Array.from(this.scriptEl.querySelectorAll('.sc-script-item'))) {
      const active = Number((el as HTMLElement).dataset.index) === this.index;
      el.classList.toggle('active', active);
      if (active) (el as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
    try { if (this.options.positionKey) localStorage.setItem(this.options.positionKey, String(this.index)); } catch { /* ignore */ }
    this.scheduleAuto();
  }

  playVoice(): void {
    const token = ++this.voiceToken;
    this.voiceAudio.pause();
    const voice = this.rows[this.index]?.voice;
    if (!this.voiceEnabled || !voice) return;
    resolveMediaUrl(this.assetRoot, 'audio', String(voice)).then(res => {
      if (this.destroyed || token !== this.voiceToken) return;
      this.voiceAudio.src = libraryFileUrl(this.assetRoot, res.file);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {});
    }).catch(() => {});
  }

  async setBgm(id: string): Promise<void> {
    if (!id) { this.bgmAudio.pause(); return; }
    try {
      const res = await resolveMediaUrl(this.assetRoot, 'audio', id);
      if (this.destroyed || this.bgmSelect.value !== id) return;
      this.bgmAudio.src = libraryFileUrl(this.assetRoot, res.file);
      await this.bgmAudio.play().catch(() => {});
    } catch { /* ignore */ }
  }

  scheduleAuto(): void {
    clearTimeout(this.autoTimer);
    if (!this.autoPlay || this.destroyed || this.rows[this.index]?.video) return;
    this.autoTimer = window.setTimeout(() => { if (this.autoPlay && !this.destroyed) this.next(); }, this.voiceAudio && !this.voiceAudio.paused ? 11000 : 6500);
  }

  next(): void {
    if (!this.rows.length) return;
    if (this.index >= this.rows.length - 1) {
      if (this.autoPlay) { this.autoPlay = false; this.autoBtn.textContent = '▶ 自动播放'; clearTimeout(this.autoTimer); }
      return;
    }
    this.index += 1;
    this.renderRow();
  }

  prev(): void {
    if (!this.rows.length) return;
    this.index = Math.max(0, this.index - 1);
    this.renderRow();
  }

  fail(err: unknown): void {
    this.errorEl.hidden = false;
    this.errorEl.textContent = `剧情加载失败：${err instanceof Error ? err.message : String(err)}`;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.autoTimer);
    window.removeEventListener('keydown', this.keyHandler);
    try { this.voiceAudio.pause(); this.bgmAudio.pause(); } catch { /* ignore */ }
    try { this.videoEl.pause(); this.videoEl.removeAttribute('src'); } catch { /* ignore */ }
    this.modelStage?.destroy();
    this.modelStage = null;
    this.rootEl?.remove();
  }
}
