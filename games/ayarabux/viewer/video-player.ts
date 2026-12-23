export class AyarabuxMotionPlayer {
  host: HTMLElement;
  video: HTMLVideoElement | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.host.classList.add('ab-motion');
  }

  async load(model: any, options: any = {}) {
    this.destroy();
    if (!model?.file) throw new Error('动态 CG 文件缺失。');
    const video = document.createElement('video');
    video.className = 'ab-motion-video';
    video.playsInline = true;
    video.loop = true;
    video.muted = true;
    video.controls = true;
    video.preload = 'auto';
    video.src = String(options.assetRoot || '') + model.file.split('/').map(encodeURIComponent).join('/');
    this.video = video;
    this.host.replaceChildren(video);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('动态 CG 加载超时。')), 20000);
      video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('动态 CG 读取失败。')); }, { once: true });
    });
    video.play().catch(() => { /* autoplay may require a user gesture */ });
  }

  setAnimation(_name: string) {}

  destroy() {
    if (this.video) {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
      this.video = null;
    }
    this.host.replaceChildren();
  }
}
