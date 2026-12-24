// Spine 3.8 runtime + Canvas 2D mesh/quad renderer for Sweet Home Maid.
import './vendor/spine-3.8.js';

const S: any = (globalThis as any).Spine38;

export interface ParsedRegion {
  name: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  offsetX: number;
  offsetY: number;
  rotate: boolean;
  u: number;
  v: number;
  u2: number;
  v2: number;
}

export function parseAtlas(text: string): { pageNames: string[]; regions: Record<string, ParsedRegion> } {
  const lines = String(text || '').split(/\r?\n/);
  const pageNames: string[] = [];
  const pageSizes: Array<{ w: number; h: number }> = [];
  const regions: Record<string, ParsedRegion> = {};
  let pageIndex = -1;
  let cur: ParsedRegion | null = null;

  const isSizeLine = (idx: number) => {
    for (let j = idx + 1; j < Math.min(lines.length, idx + 6); j++) {
      const t = lines[j].trim();
      if (!t) continue;
      return t.startsWith('size:');
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    if (!/^\s/.test(raw) && isSizeLine(i)) {
      pageIndex = pageNames.push(line) - 1;
      pageSizes[pageIndex] = { w: 1, h: 1 };
      cur = null;
      continue;
    }
    if (!cur && pageIndex >= 0 && line.startsWith('size:')) {
      const [w, h] = line.slice(5).split(',').map(n => Number(n.trim()));
      if (w > 0 && h > 0) pageSizes[pageIndex] = { w, h };
      continue;
    }
    if (!/^\s/.test(raw)) {
      if (pageIndex < 0) pageIndex = pageNames.push('page_0.png') - 1;
      cur = { name: line, page: pageIndex, x: 0, y: 0, width: 0, height: 0, originalWidth: 0, originalHeight: 0, offsetX: 0, offsetY: 0, rotate: false, u: 0, v: 0, u2: 0, v2: 0 };
      regions[line] = cur;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k === 'rotate') cur.rotate = v === 'true' || v === '90';
    else if (k === 'xy') { const [x, y] = v.split(',').map(Number); cur.x = x; cur.y = y; }
    else if (k === 'size') { const [w, h] = v.split(',').map(Number); cur.width = w; cur.height = h; }
    else if (k === 'orig') { const [w, h] = v.split(',').map(Number); cur.originalWidth = w; cur.originalHeight = h; }
    else if (k === 'offset') { const [x, y] = v.split(',').map(Number); cur.offsetX = x; cur.offsetY = y; }
  }

  for (const r of Object.values(regions)) {
    if (!r.originalWidth) r.originalWidth = r.width;
    if (!r.originalHeight) r.originalHeight = r.height;
    const ps = pageSizes[r.page] || { w: 1, h: 1 };
    r.u = r.x / ps.w;
    r.v = r.y / ps.h;
    r.u2 = (r.x + (r.rotate ? r.height : r.width)) / ps.w;
    r.v2 = (r.y + (r.rotate ? r.width : r.height)) / ps.h;
  }
  return { pageNames, regions };
}

function applyRegions(skelData: any, regions: Record<string, ParsedRegion>) {
  const skins = Array.isArray(skelData?.skins) ? skelData.skins : Object.values(skelData?.skins || {});
  for (const skin of skins as any[]) {
    for (const slotMap of Object.values(skin?.attachments || {}) as any[]) {
      for (const att of Object.values(slotMap || {}) as any[]) {
        if (!att) continue;
        const key = att.name || '';
        const region = regions[key] || (typeof att.path === 'string' ? regions[att.path] : undefined);
        if (!region) continue;
        if (att instanceof S.RegionAttachment) {
          att.setRegion(region);
          if (!att.uvs?.length) att.updateUVs?.();
          att.updateOffset();
        } else if (att instanceof S.MeshAttachment) {
          att.region = region;
        }
      }
    }
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`立绘图片加载失败：${src}`));
    img.src = src;
  });
}

export function drawTexturedTriangle(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  sx0: number, sy0: number,
  sx1: number, sy1: number,
  sx2: number, sy2: number,
  dx0: number, dy0: number,
  dx1: number, dy1: number,
  dx2: number, dy2: number
) {
  const denom = sx0 * (sy1 - sy2) + sx1 * (sy2 - sy0) + sx2 * (sy0 - sy1);
  if (Math.abs(denom) < 1e-6) return;
  const cx = (dx0 + dx1 + dx2) / 3, cy = (dy0 + dy1 + dy2) / 3;
  const expand = (x: number, y: number) => {
    const dx = x - cx, dy = y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [x + (dx / len) * 0.7, y + (dy / len) * 0.7];
  };
  const [ex0, ey0] = expand(dx0, dy0), [ex1, ey1] = expand(dx1, dy1), [ex2, ey2] = expand(dx2, dy2);
  const a = (dx0 * (sy1 - sy2) + dx1 * (sy2 - sy0) + dx2 * (sy0 - sy1)) / denom;
  const c = (dx0 * (sx2 - sx1) + dx1 * (sx0 - sx2) + dx2 * (sx1 - sx0)) / denom;
  const e = (dx0 * (sx1 * sy2 - sx2 * sy1) + dx1 * (sx2 * sy0 - sx0 * sy2) + dx2 * (sx0 * sy1 - sx1 * sy0)) / denom;
  const b = (dy0 * (sy1 - sy2) + dy1 * (sy2 - sy0) + dy2 * (sy0 - sy1)) / denom;
  const d = (dy0 * (sx2 - sx1) + dy1 * (sx0 - sx2) + dy2 * (sx1 - sx0)) / denom;
  const f = (dy0 * (sx1 * sy2 - sx2 * sy1) + dy1 * (sx2 * sy0 - sx0 * sy2) + dy2 * (sx0 * sy1 - sx1 * sy0)) / denom;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0); ctx.lineTo(ex1, ey1); ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

interface ComputedSlot {
  verts: Float32Array;
  page: number;
  uvs: Float32Array; // normalized to page texture
  triangles: number[];
  alpha: number;
}

export class SpineModelRuntime {
  skel: any;
  state: any;
  regions: Record<string, ParsedRegion>;
  images: HTMLImageElement[];
  private trackNames: string[] = [];
  private tempVerts = new Float32Array(8);

  constructor(skelJson: any, regions: Record<string, ParsedRegion>, images: HTMLImageElement[]) {
    const loader = {
      newRegionAttachment: (_skin: any, name: string) => new S.RegionAttachment(name),
      newMeshAttachment: (_skin: any, name: string) => new S.MeshAttachment(name),
      newClippingAttachment: (_skin: any, name: string) => new S.ClippingAttachment(name),
      newBoundingBoxAttachment: (_skin: any, name: string) => new S.BoundingBoxAttachment(name),
      newPathAttachment: (_skin: any, name: string) => (S.PathAttachment ? new S.PathAttachment(name) : null),
      newPointAttachment: (_skin: any, name: string) => (S.PointAttachment ? new S.PointAttachment(name) : null)
    };
    const skelData = new S.SkeletonJson(loader).readSkeletonData(skelJson);
    applyRegions(skelData, regions);
    this.skel = new S.Skeleton(skelData);
    this.skel.setToSetupPose();
    this.state = new S.AnimationState(new S.AnimationStateData(skelData));
    this.state.data.defaultMix = 0.12;
    this.regions = regions;
    this.images = images;
    this.skel.updateWorldTransform();
  }

  /** Set positional track animations; '' or null clears a track. */
  setTracks(tracks: Array<string | null | undefined>, loop = true) {
    const next = tracks || [];
    const max = Math.max(next.length, this.trackNames.length);
    for (let i = 0; i < max; i++) {
      const raw = next[i] || '';
      if (raw === (this.trackNames[i] || '')) continue;
      const usable = raw && raw !== 'none' && this.skel?.data?.findAnimation(raw) ? raw : '';
      if (usable) {
        const entry = this.state.setAnimation(i, usable, loop);
        if (entry) entry.mixDuration = 0.12;
      } else {
        this.state.clearTrack(i);
      }
      this.trackNames[i] = raw;
    }
  }

  advance(dt: number) {
    this.state.update(dt);
    this.state.apply(this.skel);
    this.skel.updateWorldTransform();
  }

  private computeSlot(slot: any): ComputedSlot | null {
    const att = slot.getAttachment ? slot.getAttachment() : slot.attachment;
    if (!att) return null;
    if (att instanceof S.RegionAttachment) {
      const region: ParsedRegion | undefined = att.region;
      if (!region || !this.images[region.page]) return null;
      att.computeWorldVertices(slot.bone, this.tempVerts, 0, 2);
      const uvs = Float32Array.from(att.uvs.subarray ? att.uvs.subarray(0, 8) : att.uvs.slice(0, 8));
      return {
        kind: 'region',
        verts: Float32Array.from(this.tempVerts.subarray(0, 8)),
        page: region.page, uvs, triangles: [0, 1, 2, 0, 2, 3],
        alpha: slot.color ? slot.color.a : 1
      } as ComputedSlot & { kind: string };
    }
    if (att instanceof S.MeshAttachment) {
      const region: ParsedRegion | undefined = att.region;
      if (!region || !this.images[region.page]) return null;
      const len: number = att.worldVerticesLength || (att.regionUVs ? att.regionUVs.length : 0);
      if (!len) return null;
      const verts = new Float32Array(len);
      att.computeWorldVertices(slot, 0, len, verts, 0, 2);
      const regionUVs: Float32Array | number[] = att.regionUVs || att.uvs || [];
      const uvs = new Float32Array(len);
      const img = this.images[region.page];
      for (let i = 0; i < len; i += 2) {
        const ru = regionUVs[i] ?? 0, rv = regionUVs[i + 1] ?? 0;
        const px = region.rotate ? region.x + rv * region.height : region.x + ru * region.width;
        const py = region.rotate ? region.y + (1 - ru) * region.width : region.y + rv * region.height;
        uvs[i] = px / img.naturalWidth;
        uvs[i + 1] = py / img.naturalHeight;
      }
      return { verts, page: region.page, uvs, triangles: att.triangles || [], alpha: slot.color ? slot.color.a : 1 };
    }
    return null;
  }

  draw(ctx: CanvasRenderingContext2D, ox: number, oy: number, k: number, filter = 'none') {
    const drawOrder = this.skel.drawOrder || [];
    const computed: Array<{ slot: any; data: ComputedSlot | null; isClip: boolean }> = [];
    for (let i = 0; i < drawOrder.length; i++) {
      const slot = drawOrder[i];
      const att = slot.getAttachment ? slot.getAttachment() : slot.attachment;
      const isClip = Boolean(att && att instanceof S.ClippingAttachment);
      const data = att && !isClip ? this.computeSlot(slot) : null;
      computed.push({ slot, data, isClip });
    }
    const popIndices: number[] = [];
    let clipDepth = 0;
    for (let i = 0; i < drawOrder.length; i++) {
      while (popIndices.length && popIndices[popIndices.length - 1] === i) {
        ctx.restore();
        popIndices.pop();
        clipDepth--;
      }
      const entry = computed[i];
      if (entry.isClip) {
        const att = entry.slot.getAttachment ? entry.slot.getAttachment() : entry.slot.attachment;
        try {
          const len: number = att.worldVerticesLength || 0;
          if (len >= 6) {
            const cv = new Float32Array(len);
            att.computeWorldVertices(entry.slot, 0, len, cv, 0, 2);
            ctx.save();
            ctx.beginPath();
            ctx.moveTo(ox + cv[0] * k, oy + cv[1] * k);
            for (let p = 2; p < len; p += 2) ctx.lineTo(ox + cv[p] * k, oy + cv[p + 1] * k);
            ctx.closePath();
            ctx.clip();
            clipDepth++;
            const endSlot = att.endSlot;
            let endIdx = drawOrder.length;
            if (endSlot) {
              const ei = drawOrder.indexOf(endSlot);
              if (ei >= 0) endIdx = ei + 1;
            }
            popIndices.push(endIdx);
          }
        } catch { /* ignore malformed clip */ }
        continue;
      }
      const data = entry.data;
      if (!data) continue;
      const img = this.images[data.page];
      if (!img) continue;
      ctx.save();
      ctx.globalAlpha = data.alpha;
      ctx.filter = filter;
      for (let t = 0; t + 2 < data.triangles.length; t += 3) {
        const i0 = data.triangles[t] * 2, i1 = data.triangles[t + 1] * 2, i2 = data.triangles[t + 2] * 2;
        drawTexturedTriangle(
          ctx, img,
          data.uvs[i0] * img.naturalWidth, data.uvs[i0 + 1] * img.naturalHeight,
          data.uvs[i1] * img.naturalWidth, data.uvs[i1 + 1] * img.naturalHeight,
          data.uvs[i2] * img.naturalWidth, data.uvs[i2 + 1] * img.naturalHeight,
          ox + data.verts[i0] * k, oy + data.verts[i0 + 1] * k,
          ox + data.verts[i1] * k, oy + data.verts[i1 + 1] * k,
          ox + data.verts[i2] * k, oy + data.verts[i2 + 1] * k
        );
      }
      ctx.restore();
    }
    while (clipDepth-- > 0) ctx.restore();
  }

  measure(): { minX: number; maxX: number; minY: number; maxY: number } | null {
    const drawOrder = this.skel.drawOrder || [];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, found = false;
    for (let i = 0; i < drawOrder.length; i++) {
      const data = this.computeSlot(drawOrder[i]);
      if (!data) continue;
      for (let j = 0; j < data.verts.length; j += 2) {
        const x = data.verts[j], y = data.verts[j + 1];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        found = true;
      }
    }
    return found ? { minX, maxX, minY, maxY } : null;
  }
}

const modelDescriptorCache = new Map<string, Promise<{ descriptor: any; assetRoot: string }>>();

export function fetchModelDescriptor(model: any, assetRoot: string): Promise<{ descriptor: any; assetRoot: string }> {
  const key = `${model.id || model.logicalPath}|${model.file || ''}`;
  let pending = modelDescriptorCache.get(key);
  if (!pending) {
    pending = (async () => {
      let rel = model.file || '';
      const cleanRoot = assetRoot.endsWith('/') ? assetRoot : `${assetRoot}/`;
      if (!rel && model.logicalPath) {
        const base = assetRoot.replace(/library\/$/, 'api/media-resolve');
        const apiUrl = `${base}?k=model&u=${encodeURIComponent(model.logicalPath)}`;
        const res = await fetch(apiUrl);
        const json: any = await res.json();
        if (!res.ok || !json.file) throw new Error(json.error || '立绘资源获取失败');
        rel = json.file;
      }
      if (!rel) throw new Error('立绘尚未下载且无路径信息');
      const url = `${cleanRoot}${rel.split('/').map(encodeURIComponent).join('/')}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error('立绘模型文件读取失败');
      const descriptor = await res.json();
      return { descriptor, assetRoot: cleanRoot };
    })();
    modelDescriptorCache.set(key, pending);
    pending.catch(() => modelDescriptorCache.delete(key));
  }
  return pending;
}

export async function createRuntimeFromDescriptor(
  descriptor: { skeleton: any; atlasText: string; pages: string[] },
  urlFor: (rel: string) => string
): Promise<SpineModelRuntime> {
  const parsed = parseAtlas(descriptor.atlasText);
  const images = await Promise.all(descriptor.pages.map(rel => loadImage(urlFor(rel))));
  return new SpineModelRuntime(descriptor.skeleton, parsed.regions, images);
}

/** Player used by the CLH character detail page for animated Spine portraits. */
export class Player {
  private host: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private runtime: SpineModelRuntime | null = null;
  private raf = 0;
  private last = 0;
  private destroyed = false;
  private defaultAnimation = '';
  private resizeObs: ResizeObserver | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'shm-portrait-canvas';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    host.appendChild(this.canvas);
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D 不可用');
    this.ctx = ctx;
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(host);
    this.resize();
  }

  private resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(300, Math.round((rect.width || 500) * dpr));
    const h = Math.max(300, Math.round((rect.height || 620) * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
  }

  async load(model: any, options: { animation?: string; assetRoot?: string } = {}) {
    const assetRoot = options.assetRoot || '/library/';
    const { descriptor, assetRoot: root } = await fetchModelDescriptor(model, assetRoot);
    if (this.destroyed) return;
    const runtime = await createRuntimeFromDescriptor(descriptor, rel => `${root}${rel.split('/').map(encodeURIComponent).join('/')}`);
    if (this.destroyed) return;
    const animations: string[] = descriptor.skeleton?.animations ? Object.keys(descriptor.skeleton.animations) : [];
    this.defaultAnimation = options.animation && descriptor.skeleton?.animations?.[options.animation]
      ? options.animation
      : pickIdleAnimation(animations);
    this.runtime = runtime;
    this.baseTracks = Array.isArray(model.defaultTracks) && model.defaultTracks.length
      ? model.defaultTracks.map((t: unknown) => String(t || ''))
      : null;
    if (this.baseTracks) runtime.setTracks(this.baseTracks, true);
    else if (this.defaultAnimation) runtime.setTracks([this.defaultAnimation], true);
    runtime.advance(0.01);
    this.last = performance.now();
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    if (this.destroyed || !this.runtime) return;
    const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.runtime.advance(dt);
    const w = this.canvas.width, h = this.canvas.height;
    this.ctx.clearRect(0, 0, w, h);
    const b = this.runtime.measure();
    if (b && b.maxY > b.minY) {
      const pad = 0.9;
      const k = Math.min((w * 0.9) / (b.maxX - b.minX || 1), (h * pad) / (b.maxY - b.minY));
      const ox = w / 2 - ((b.minX + b.maxX) / 2) * k;
      const oy = h * 0.05 - b.minY * k;
      this.runtime.draw(this.ctx, ox, oy, k);
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  private baseTracks: string[] | null = null;

  setAnimation(name: string) {
    if (!this.runtime) return;
    if (this.baseTracks) {
      const tracks = this.baseTracks.slice();
      if (name && this.runtime.skel?.data?.findAnimation(name)) {
        const prefix = name.includes('/') ? name.split('/')[0] : '';
        const idx = prefix ? tracks.findIndex(t => t.startsWith(`${prefix}/`)) : -1;
        tracks[idx >= 0 ? idx : 0] = name;
      }
      this.runtime.setTracks(tracks, true);
      return;
    }
    const target = name || this.defaultAnimation;
    this.runtime.setTracks([target], true);
  }

  destroy() {
    this.destroyed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.resizeObs?.disconnect();
    this.canvas.remove();
    this.runtime = null;
  }
}

function pickIdleAnimation(animations: string[]): string {
  const preferred = ['wait1', 'Wait', 'idle', 'Idle', 'idle_01', 'pose_01', 'animation_0'];
  for (const p of preferred) if (animations.includes(p)) return p;
  return animations.find(n => /idle|wait/i.test(n)) || animations[0] || '';
}
