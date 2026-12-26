import type { AnyMap } from '../src/types.ts';

interface HItem {
  idx: number;
  start: number;
  duration: number;
  resType: number;
  track: number;
  loop: boolean;
  vol: number;
  keyPath: string;
  videoRel: string;
  catVideo: { start: number; end: number } | null;
  text: string;
  speaker: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function btn(label: string, cls = ''): HTMLButtonElement {
  const b = el('button', `khe-btn ${cls}`.trim(), label);
  b.type = 'button';
  return b;
}

function fmtMs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export class HSceneStoryPlayer {
  private host: HTMLElement;
  private options: AnyMap;
  private metadata: AnyMap;
  private apiBase: string;
  private items: HItem[] = [];
  private imageItems: HItem[] = [];
  private durationMs = 60000;
  private coverKeyPath = '';

  private root: HTMLDivElement | null = null;
  private stageWrap: HTMLDivElement | null = null;
  private imgEl: HTMLImageElement | null = null;
  private videoLayer: HTMLDivElement | null = null;
  private speakerEl: HTMLDivElement | null = null;
  private textEl: HTMLDivElement | null = null;
  private badgeEl: HTMLSpanElement | null = null;
  private bannerEl: HTMLDivElement | null = null;
  private bannerMsgEl: HTMLSpanElement | null = null;
  private seekEl: HTMLInputElement | null = null;
  private timeEl: HTMLSpanElement | null = null;
  private playBtn: HTMLButtonElement | null = null;
  private volInput: HTMLInputElement | null = null;
  private linesPanel: HTMLDivElement | null = null;

  private tMs = 0;
  private playing = false;
  private speed = 1;
  private masterVol = 0.9;
  private lastTick = 0;
  private timer: number | null = null;
  private shownImageKp = '';
  private shownTextKey = '';
  private retryNonce = 0;
  private draggingSeek = false;
  private destroyed = false;

  private activeAudios = new Map<number, HTMLAudioElement>();
  private videoEls = new Map<number, HTMLVideoElement>();
  private videoUrlPromises = new Map<string, Promise<string | null>>();
  private onKeyDown: (e: KeyboardEvent) => void;

  constructor(host: HTMLElement, options: AnyMap, metadata: AnyMap) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    const assetRoot = String(this.options.assetRoot || '/games/khe/library/');
    this.apiBase = assetRoot.replace(/\/library\/?$/, '/api/');
    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes((e.target as HTMLElement)?.tagName || '')) {
        e.preventDefault();
        this.togglePlay();
      }
    };
  }

  async load(data: AnyMap): Promise<void> {
    this.destroyed = false;
    const rawItems = Array.isArray(data.items) ? data.items : [];
    this.items = rawItems.map((r: AnyMap, idx: number): HItem => ({
      idx,
      start: Number(r.start || 0),
      duration: Number(r.duration || 0),
      resType: Number(r.resType || 0),
      track: Number(r.track || 0),
      loop: Boolean(r.loop),
      vol: r.vol == null ? 100 : Number(r.vol),
      keyPath: String(r.keyPath || ''),
      videoRel: String(r.videoRel || ''),
      catVideo: r.catVideo ? { start: Number(r.catVideo.start || 0), end: Number(r.catVideo.end || 0) } : null,
      text: String(r.text || ''),
      speaker: String(r.speaker || '')
    }));
    this.imageItems = this.items.filter(it => it.resType === 3 && it.track === 1 && it.keyPath);
    this.durationMs = Math.max(1000, Number(data.durationMs || 60000) || 60000);
    this.coverKeyPath = String(data.coverKeyPath || '');
    this.tMs = 0;
    this.playing = true;

    this.buildUi(data);
    document.addEventListener('keydown', this.onKeyDown);
    this.lastTick = performance.now();
    this.timer = window.setInterval(() => this.tick(), 100);
    this.render(true);
  }

  private assetUrl(rel: string): string {
    const fn = this.options.asset;
    if (typeof fn === 'function') return String(fn(rel));
    const root = String(this.options.assetRoot || '/games/khe/library/');
    return `${root}${rel.split('/').map(encodeURIComponent).join('/')}`;
  }

  private mediaUrl(kp: string, bust = false): string {
    const extra = bust ? `&r=${Date.now()}-${this.retryNonce}` : '';
    return `${this.apiBase}media?kp=${encodeURIComponent(kp)}${extra}`;
  }

  private buildUi(data: AnyMap): void {
    this.host.replaceChildren();
    const root = el('div', 'khe-h-root');

    const bar = el('div', 'khe-h-toolbar');
    const playBtn = btn('暂停 ⏸', 'primary');
    const restartBtn = btn('从头播放');
    const endBtn = btn('跳到结尾');
    const linesBtn = btn('台词列表');
    const dlBtn = btn('下载本场 CG/语音');
    const sessionBtn = btn('更新会话 Token');

    const speedLabel = el('label', 'khe-label');
    const speedSel = el('select', 'khe-select');
    for (const v of [1, 1.25, 1.5, 2]) {
      const o = document.createElement('option');
      o.value = String(v);
      o.textContent = `${v}x`;
      speedSel.append(o);
    }
    speedSel.addEventListener('change', () => { this.speed = Number(speedSel.value || 1) || 1; });
    speedLabel.append(document.createTextNode('倍速 '), speedSel);

    const volLabel = el('label', 'khe-label');
    const volInput = el('input', 'khe-vol');
    volInput.type = 'range';
    volInput.min = '0';
    volInput.max = '100';
    volInput.value = '90';
    volInput.addEventListener('input', () => { this.masterVol = Number(volInput.value || 0) / 100; });
    volLabel.append(document.createTextNode('音量 '), volInput);

    bar.append(playBtn, restartBtn, endBtn, linesBtn, dlBtn, sessionBtn, speedLabel, volLabel);
    root.append(bar);

    const wrap = el('div', 'khe-h-stage');
    const imgEl = el('img', 'khe-h-img');
    imgEl.alt = '';
    imgEl.addEventListener('error', () => {
      this.showBanner('图片素材未能加载（可能尚未配置会话或会话已过期）。配置会话后点击「重试加载素材」。');
    });
    const videoLayer = el('div', 'khe-h-videos');
    const badge = el('span', 'khe-h-badge', '准备播放…');
    const dialogBox = el('div', 'khe-h-dialog');
    const speakerEl = el('div', 'khe-h-speaker', '');
    const textEl = el('div', 'khe-h-text', '');
    dialogBox.append(speakerEl, textEl);
    wrap.append(imgEl, videoLayer, badge, dialogBox);
    wrap.addEventListener('dblclick', () => {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void wrap.requestFullscreen?.().catch(() => {});
    });
    root.append(wrap);

    const banner = el('div', 'khe-h-banner');
    banner.hidden = true;
    const bannerMsg = el('span', 'khe-h-banner-msg', '');
    const openSessionBtn = btn('打开会话配置（粘贴 Token）', 'primary');
    const retryBtn = btn('重试加载素材');
    openSessionBtn.addEventListener('click', () => {
      const trigger = document.getElementById('discover-characters') as HTMLButtonElement | null;
      if (trigger) trigger.click();
    });
    retryBtn.addEventListener('click', () => this.retryMedia());
    banner.append(bannerMsg, openSessionBtn, retryBtn);
    root.append(banner);

    const transport = el('div', 'khe-h-transport');
    const seekLabel = el('label', 'khe-seek-label');
    const seekEl = el('input', 'khe-seek');
    seekEl.type = 'range';
    seekEl.min = '0';
    seekEl.max = String(this.durationMs);
    seekEl.step = '100';
    seekEl.value = '0';
    const timeEl = el('span', 'khe-time', `00:00 / ${fmtMs(this.durationMs)}`);
    seekEl.addEventListener('input', () => { this.draggingSeek = true; });
    seekEl.addEventListener('change', () => {
      this.seekTo(Number(seekEl.value || 0));
      this.draggingSeek = false;
    });
    seekLabel.append(seekEl);
    transport.append(seekLabel, timeEl);
    root.append(transport);

    const linesPanel = el('div', 'khe-h-lines');
    linesPanel.hidden = true;
    const lineList = Array.isArray(data.lines) ? data.lines : [];
    for (const l of lineList) {
      const startMs = Number(l.start || 0);
      const label = `${fmtMs(startMs)}  ${l.speaker ? `【${String(l.speaker)}】` : ''}${String(l.text || '')}`;
      const lb = btn(label, 'khe-line-btn');
      lb.addEventListener('click', () => this.seekTo(startMs));
      linesPanel.append(lb);
    }
    root.append(linesPanel);

    playBtn.addEventListener('click', () => this.togglePlay());
    restartBtn.addEventListener('click', () => { this.seekTo(0); this.setPlaying(true); });
    endBtn.addEventListener('click', () => { this.seekTo(Math.max(0, this.durationMs - 1200)); this.setPlaying(true); });
    linesBtn.addEventListener('click', () => { linesPanel.hidden = !linesPanel.hidden; });
    sessionBtn.addEventListener('click', () => {
      const trigger = document.getElementById('discover-characters') as HTMLButtonElement | null;
      if (trigger) trigger.click();
    });
    dlBtn.addEventListener('click', () => {
      dlBtn.disabled = true;
      dlBtn.textContent = '后台下载中…';
      const storyId = String(this.metadata?.id || data.id || '');
      fetch(`${this.apiBase}collect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: storyId, scope: 'all' })
      }).then(r => r.json()).then((j: AnyMap) => {
        if (j.error) {
          dlBtn.textContent = `下载失败：${String(j.error).slice(0, 20)}`;
        } else {
          dlBtn.textContent = '已加入后台下载 ✓';
        }
      }).catch(() => { dlBtn.textContent = '下载请求失败'; });
      window.setTimeout(() => { dlBtn.disabled = false; dlBtn.textContent = '下载本场 CG/语音'; }, 8000);
    });

    this.host.append(root);
    this.root = root;
    this.stageWrap = wrap;
    this.imgEl = imgEl;
    this.videoLayer = videoLayer;
    this.speakerEl = speakerEl;
    this.textEl = textEl;
    this.badgeEl = badge;
    this.bannerEl = banner;
    this.bannerMsgEl = bannerMsg;
    this.seekEl = seekEl;
    this.timeEl = timeEl;
    this.playBtn = playBtn;
    this.volInput = volInput;
    this.linesPanel = linesPanel;
  }

  private showBanner(msg: string): void {
    if (this.destroyed || !this.bannerEl || !this.bannerMsgEl) return;
    this.bannerMsgEl.textContent = msg;
    this.bannerEl.hidden = false;
  }

  private retryMedia(): void {
    this.retryNonce++;
    if (this.bannerEl) this.bannerEl.hidden = true;
    this.videoUrlPromises.clear();
    for (const [, v] of this.videoEls) {
      const rel = v.dataset.videorel || '';
      delete v.dataset.loadedSrc;
      if (rel) void this.ensureVideoSrc(rel, v);
    }
    if (this.imgEl && this.shownImageKp) {
      const kp = this.shownImageKp;
      this.shownImageKp = '';
      this.shownImageKp = kp;
      this.imgEl.src = this.mediaUrl(kp, true);
    }
    for (const [idx, a] of this.activeAudios) {
      const it = this.items[idx];
      if (it) a.src = this.mediaUrl(it.keyPath, true);
    }
  }

  private togglePlay(): void {
    this.setPlaying(!this.playing);
  }

  private setPlaying(p: boolean): void {
    this.playing = p;
    this.lastTick = performance.now();
    if (this.playBtn) this.playBtn.textContent = p ? '暂停 ⏸' : '播放 ▶';
    if (!p) {
      for (const [, a] of this.activeAudios) a.pause();
      for (const [, v] of this.videoEls) v.pause();
    }
  }

  private seekTo(ms: number): void {
    const next = Math.max(0, Math.min(this.durationMs, ms));
    this.tMs = next;
    for (const [, a] of this.activeAudios) {
      a.pause();
    }
    this.activeAudios.clear();
    this.shownTextKey = '';
    this.render(true);
  }

  private tick(): void {
    if (this.destroyed) return;
    const now = performance.now();
    const dt = Math.min(300, Math.max(0, now - this.lastTick));
    this.lastTick = now;
    if (this.playing) {
      this.tMs += dt * this.speed;
      if (this.tMs >= this.durationMs) {
        this.tMs = this.durationMs;
        this.setPlaying(false);
      }
    }
    this.render(false);
    this.syncVideos();
    this.syncAudios();
  }

  private render(forceText: boolean): void {
    if (this.seekEl && !this.draggingSeek) this.seekEl.value = String(Math.round(this.tMs));
    if (this.timeEl) this.timeEl.textContent = `${fmtMs(this.tMs)} / ${fmtMs(this.durationMs)}`;

    // 静态 CG：取 tMs 之前最后开始的一张（天然覆盖空隙且 seek 确定性一致）
    let imgKp = this.coverKeyPath;
    for (const it of this.imageItems) {
      if (it.start <= this.tMs) imgKp = it.keyPath;
      else break;
    }
    if (imgKp && imgKp !== this.shownImageKp && this.imgEl) {
      this.shownImageKp = imgKp;
      this.imgEl.src = this.mediaUrl(imgKp);
    }

    // 当前台词：优先 track 3（带角色名），否则 track 4 旁白；有激活文本则显示最新开始的那条
    let curLine: HItem | null = null;
    for (const it of this.items) {
      if (!it.text || it.resType !== 1) continue;
      const dur = Math.max(1200, it.duration || 0);
      if (it.start <= this.tMs && this.tMs < it.start + dur) {
        if (!curLine || it.start >= curLine.start) curLine = it;
      }
    }
    const textKey = curLine ? `${curLine.idx}:${curLine.start}` : '';
    if ((forceText || textKey !== this.shownTextKey)) {
      this.shownTextKey = textKey;
      if (this.speakerEl && this.textEl) {
        if (curLine) {
          this.speakerEl.textContent = curLine.speaker || '';
          this.speakerEl.style.display = curLine.speaker ? 'block' : 'none';
          this.textEl.textContent = curLine.text;
        } else {
          this.speakerEl.style.display = 'none';
          this.textEl.textContent = '';
        }
      }
    }
  }

  private activeVideoItems(): HItem[] {
    const out: HItem[] = [];
    for (const it of this.items) {
      if (it.resType !== 2 || !it.videoRel) continue;
      const dur = it.duration > 0 ? it.duration : 30000;
      if (this.tMs >= it.start && this.tMs < it.start + dur) out.push(it);
    }
    return out.slice(-2);
  }

  private syncVideos(): void {
    const active = this.activeVideoItems();
    const activeSet = new Set(active.map(it => it.idx));
    for (const [idx, v] of this.videoEls) {
      if (!activeSet.has(idx)) {
        v.pause();
        v.style.display = 'none';
      }
    }
    for (const it of active) {
      let v = this.videoEls.get(it.idx);
      if (!v) {
        v = document.createElement('video');
        v.className = 'khe-h-video';
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        v.preload = 'auto';
        v.dataset.videorel = it.videoRel;
        v.addEventListener('error', () => {
          if (!v?.dataset.loadedSrc) return;
        });
        v.addEventListener('timeupdate', () => {
          if (it.catVideo && it.catVideo.end > it.catVideo.start && v) {
            if (v.currentTime * 1000 >= it.catVideo.end) v.currentTime = it.catVideo.start / 1000;
          }
        });
        this.videoLayer?.append(v);
        this.videoEls.set(it.idx, v);
        void this.ensureVideoSrc(it.videoRel, v);
      }
      v.style.display = 'block';
      v.loop = it.loop || true;
      v.muted = it.vol === 0 || this.masterVol === 0;
      v.volume = Math.max(0, Math.min(1, (it.vol / 100) * this.masterVol));
      if (v.readyState >= 2) {
        if (this.playing) {
          const targetOffset = Math.max(0, (this.tMs - it.start) / 1000);
          if (Math.abs(v.currentTime - targetOffset) > 3.5) {
            try { v.currentTime = targetOffset; } catch { /* ignore seek race */ }
          }
          v.playbackRate = this.speed;
          v.play().catch(() => { /* user gesture may be required */ });
        } else {
          v.pause();
        }
      }
    }
  }

  private ensureVideoSrc(rel: string, v: HTMLVideoElement): Promise<string | null> {
    if (!this.videoUrlPromises.has(rel)) {
      if (this.badgeEl) this.badgeEl.textContent = '首次加载视频转码中（约 10~60 秒）…';
      const p = fetch(`${this.apiBase}hls-video?rel=${encodeURIComponent(rel)}`, { cache: 'no-store' })
        .then(async r => {
          const j = await r.json() as AnyMap;
          if (!r.ok || !j.ok || !j.file) {
            if (j.code === 'SESSION_REQUIRED' || Number(r.status) === 503) {
              this.showBanner(`视频加载需要会话 Token：${String(j.error || '')}`);
            }
            throw new Error(String(j.error || `视频服务返回 ${r.status}`));
          }
          return this.assetUrl(String(j.file));
        })
        .catch(e => {
          if (this.badgeEl) this.badgeEl.textContent = `视频加载失败：${e?.message || e}（点击重试）`;
          return null;
        });
      this.videoUrlPromises.set(rel, p);
    }
    return this.videoUrlPromises.get(rel)!.then(url => {
      if (url && !this.destroyed && v.dataset.loadedSrc !== url) {
        v.dataset.loadedSrc = url;
        v.src = url;
        if (this.badgeEl) this.badgeEl.textContent = this.tMs > 0 ? '' : '播放中';
      }
      return url;
    });
  }

  private syncAudios(): void {
    const seen = new Set<number>();
    for (const it of this.items) {
      if (it.resType !== 4 || !it.keyPath) continue;
      const dur = it.duration > 0 ? it.duration : 2000;
      const inWindow = this.tMs >= it.start && this.tMs < it.start + dur;
      let a = this.activeAudios.get(it.idx);
      if (inWindow) {
        seen.add(it.idx);
        if (!a) {
          a = new Audio(this.mediaUrl(it.keyPath));
          a.preload = 'auto';
          a.dataset.itemIdx = String(it.idx);
          a.addEventListener('error', () => {
            // 音频加载失败（多为会话未配置），显示提示
            if (a?.networkState === 3) {
              this.showBanner('语音素材未能加载（可能尚未配置会话 Token）。配置会话后点击「重试加载素材」。');
            }
          });
          this.activeAudios.set(it.idx, a);
          // 支持从片段中途继续播放
          const offsetSec = (this.tMs - it.start) / 1000;
          if (offsetSec > 0.25) {
            a.addEventListener('loadedmetadata', () => {
              try {
                if (Number.isFinite(a!.duration) && offsetSec < a!.duration) a!.currentTime = offsetSec;
              } catch { /* ignore */ }
            });
          }
        }
        a.loop = Boolean(it.loop);
        a.volume = Math.max(0, Math.min(1, (it.vol / 100) * this.masterVol));
        if (this.playing && a.paused && !a.ended) {
          a.play().catch(() => { /* ignore play rejection */ });
        } else if (!this.playing && !a.paused) {
          a.pause();
        }
      } else if (a) {
        if (this.tMs < it.start || this.tMs > it.start + dur + 1500) {
          a.pause();
          a.removeAttribute('src');
          a.load();
          this.activeAudios.delete(it.idx);
        }
      }
    }
    void seen;
  }

  fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.host.replaceChildren(el('p', 'khe-error', `H 场景加载失败：${msg}`));
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    document.removeEventListener('keydown', this.onKeyDown);
    for (const [, a] of this.activeAudios) {
      a.pause();
      a.removeAttribute('src');
    }
    this.activeAudios.clear();
    for (const [, v] of this.videoEls) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    this.videoEls.clear();
    this.root?.remove();
    this.root = null;
  }
}
