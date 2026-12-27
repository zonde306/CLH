interface MotionSource {
  label: string;
  file: string;
  u: string;
}

interface MotionModel {
  id?: string;
  file?: string;
  u?: string;
  animations?: string[];
  sources?: MotionSource[];
}

function encodePath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

export async function resolveMediaUrl(assetRoot: string, kind: string, u: string): Promise<string> {
  const cleanRoot = assetRoot.endsWith('/') ? assetRoot : `${assetRoot}/`;
  const apiBase = cleanRoot.replace(/library\/$/, 'api/');
  const res = await fetch(`${apiBase}media-resolve?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.file) throw new Error(data?.error || `媒体资源解析失败（${res.status}）`);
  return cleanRoot + encodePath(String(data.file).replace(/^library\//, ''));
}

/** MP4 stage-motion player used by the shell inline preview and expand dialog. */
export class KamipuriMotionPlayer {
  host: HTMLElement;
  video: HTMLVideoElement;
  assetRoot = 'library/';
  sources: MotionSource[] = [];
  currentLabel = '';
  model: MotionModel | null = null;
  loadToken = 0;
  destroyed = false;

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    this.video = document.createElement('video');
    this.video.className = 'kp-motion-video';
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.preload = 'auto';
    this.video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;background:#05070c;';
    host.replaceChildren(this.video);
    this.video.addEventListener('click', () => {
      if (this.video.paused) this.video.play().catch(() => {});
      else this.video.pause();
    });
  }

  private sourceFor(name: string): MotionSource | null {
    if (!this.sources.length) {
      const u = this.model?.u || '';
      return u ? { label: name || 'play', u, file: this.model?.file || '' } : null;
    }
    return this.sources.find(s => s.label === name) || this.sources[0];
  }

  private syncSelects(label: string): void {
    const pairs: Array<[string, string]> = [['inline-motion-stage', 'inline-animation-select'], ['motion-stage', 'animation-select']];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (sel && Array.from(sel.options).some(o => o.value === label)) sel.value = label;
    }
  }

  async load(model: MotionModel, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.model = model;
    this.destroyed = false;
    if (Array.isArray(model.sources) && model.sources.length) {
      this.sources = model.sources;
    } else if (model.u) {
      this.sources = [{ label: model.animations?.[0] || 'play', u: model.u, file: model.file || '' }];
    } else {
      this.sources = [];
    }
    if (options.assetRoot) this.assetRoot = options.assetRoot;
    const label = options.animation && this.sources.some(s => s.label === options.animation)
      ? options.animation
      : this.sources[0]?.label || '';
    this.currentLabel = label;
    this.syncSelects(label);
    await this.playLabel(label, token);
  }

  private async playLabel(label: string, token: number): Promise<void> {
    const src = this.sourceFor(label);
    if (!src || !src.u) throw new Error('动态视频信息缺失');
    let url = '';
    try {
      url = await resolveMediaUrl(this.assetRoot, 'video', src.u);
    } catch {
      url = `https://tcd3-master-front.tencross.site/res/${encodePath(src.u)}`;
    }
    if (this.destroyed || token !== this.loadToken) return;
    const loop = /_loop/i.test(src.u) || this.sources.length === 1;
    if (this.video.src !== new URL(url, location.href).href) {
      this.video.loop = loop;
      this.video.src = url;
    }
    this.video.loop = loop;
    try { await this.video.play(); } catch { /* autoplay deferred */ }
  }

  setAnimation(name: string): void {
    if (!name || this.destroyed) return;
    this.currentLabel = name;
    this.loadToken++;
    this.syncSelects(name);
    this.playLabel(name, this.loadToken).catch(() => {});
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch { /* ignore */ }
    this.video.remove();
  }
}

export default KamipuriMotionPlayer;
