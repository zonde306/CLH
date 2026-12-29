export function libraryUrl(assetRoot: string, relFile: string): string {
  return String(assetRoot || '').replace(/\/?$/, '/') + String(relFile || '').split('/').map(encodeURIComponent).join('/');
}

export function sessionBaseFromAssetRoot(assetRoot: string): string {
  return String(assetRoot || '').replace(/library\/?$/, '');
}

/**
 * Hero MP4s pack RGB in the top half and a grayscale alpha mask in the bottom half
 * (official shader UI/VideoAlphaSplit). Normal videos play directly in <video>.
 */
export class RenkakoukiMotionPlayer {
  host: HTMLElement;
  video: HTMLVideoElement | null = null;
  canvas: HTMLCanvasElement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private alphaMode = false;
  private framesDrawn = 0;

  constructor(host: HTMLElement) {
    this.host = host;
    this.host.classList.add('rk-motion');
  }

  async load(model: any, options: any = {}) {
    this.destroy();
    const mySeq = ++this.seq;
    if (!model) throw new Error('动态资源文件缺失。');
    const assetRoot = String(options?.assetRoot || '');
    const videoKey = String(model.video || '');
    const localRel = model.localVideo || (videoKey ? `media/video/${videoKey.split('/').pop()}` : '');
    if (!localRel && !model.file) throw new Error('动态资源文件缺失。');

    const video = document.createElement('video');
    video.className = 'rk-motion-video';
    video.playsInline = true;
    video.loop = true;
    video.controls = true;
    video.preload = 'auto';
    this.video = video;

    const ready = (src: string) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('动态资源加载超时。')), 30000);
      video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('video error')); }, { once: true });
      video.src = src;
      video.load();
    });

    let localOk = false;
    try {
      await ready(localRel ? libraryUrl(assetRoot, localRel) : libraryUrl(assetRoot, model.file));
      localOk = true;
    } catch {
      // Will fall back via media-resolve below
    }
    if (mySeq !== this.seq || this.video !== video) return;

    if (!localOk) {
      const base = sessionBaseFromAssetRoot(assetRoot);
      const key = videoKey || model.f || localRel;
      const resp = await fetch(`${base}api/media-resolve?k=video&u=${encodeURIComponent(key)}`);
      const info = await resp.json();
      if (mySeq !== this.seq || this.video !== video) return;
      if (!resp.ok || !info.file) throw new Error(info.error || '动态视频读取失败。');
      await ready(libraryUrl(assetRoot, info.file));
      if (mySeq !== this.seq || this.video !== video) return;
    }

    if (video.videoWidth > 0 && video.videoHeight === video.videoWidth * 2) {
      this.setupAlphaSplit(video);
    } else {
      this.host.replaceChildren(video);
    }

    video.play().catch(() => { /* autoplay may require a user gesture */ });
  }

  private setupAlphaSplit(video: HTMLVideoElement) {
    this.alphaMode = true;
    const w = video.videoWidth;
    const h2 = video.videoHeight / 2;

    // Keep <video> active offscreen (not display:none) so decoding & audio continue
    video.style.position = 'absolute';
    video.style.left = '-10000px';
    video.style.top = '0';
    video.style.width = `${w}px`;
    video.style.height = `${video.videoHeight}px`;
    video.style.pointerEvents = 'none';

    const canvas = document.createElement('canvas');
    canvas.className = 'rk-alpha-canvas';
    canvas.dataset.alphaSplit = '1';
    canvas.width = w;
    canvas.height = h2;
    this.canvas = canvas;

    const offscreen = document.createElement('canvas');
    offscreen.width = w;
    offscreen.height = h2;
    const offCtx = offscreen.getContext('2d', { willReadFrequently: true });
    const ctx = canvas.getContext('2d');
    if (!ctx || !offCtx) { this.host.replaceChildren(video); this.alphaMode = false; return; }

    const bar = document.createElement('div');
    bar.className = 'rk-alpha-bar';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'rk-btn';
    playBtn.textContent = '暂停';
    playBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      if (video.paused) { video.play().catch(() => {}); } else video.pause();
      playBtn.textContent = video.paused ? '播放' : '暂停';
    });
    const soundBtn = document.createElement('button');
    soundBtn.type = 'button';
    soundBtn.className = 'rk-btn';
    soundBtn.textContent = '声音：开';
    soundBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      video.muted = !video.muted;
      soundBtn.textContent = `声音：${video.muted ? '关' : '开'}`;
    });
    bar.append(playBtn, soundBtn);

    const wrap = document.createElement('div');
    wrap.className = 'rk-alpha-wrap';
    wrap.append(canvas, bar);
    this.host.replaceChildren(video, wrap);

    const drawFrame = () => {
      if (!this.alphaMode || this.video !== video) return;
      if (video.readyState >= 2 && !video.paused) {
        try {
          offCtx.drawImage(video, 0, 0, w, h2, 0, 0, w, h2);
          const rgbData = offCtx.getImageData(0, 0, w, h2).data;
          offCtx.drawImage(video, 0, h2, w, h2, 0, 0, w, h2);
          const maskData = offCtx.getImageData(0, 0, w, h2).data;
          const out = ctx.createImageData(w, h2);
          const out32 = new Uint32Array(out.data.buffer);
          const rgb32 = new Uint32Array(rgbData.buffer.slice(rgbData.byteOffset, rgbData.byteOffset + rgbData.byteLength));
          const mask32 = new Uint32Array(maskData.buffer.slice(maskData.byteOffset, maskData.byteOffset + maskData.byteLength));
          for (let j = 0; j < out32.length; j++) {
            const a = mask32[j] & 0xff;
            out32[j] = ((a << 24) >>> 0) | (rgb32[j] & 0x00ffffff);
          }
          ctx.putImageData(out, 0, 0);
          this.framesDrawn++;
          canvas.dataset.frame = String(this.framesDrawn);
        } catch { /* ignore transient decode states */ }
      }
      this.timer = setTimeout(drawFrame, 33);
    };
    drawFrame();
  }

  setAnimation(_name: string) {}

  destroy() {
    this.seq++;
    this.alphaMode = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.video) {
      this.video.pause();
      this.video.removeAttribute('src');
      try { this.video.load(); } catch { /* ignore */ }
      this.video = null;
    }
    this.canvas = null;
    this.host.replaceChildren();
  }
}
