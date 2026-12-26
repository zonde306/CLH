// Spine 3.8 runtime (Canvas2D mesh/quad renderer) for Sapphire Sphere Rebirth.
import './vendor/spine-3.8.js';

const S: any = (globalThis as any).Spine38;

interface ParsedRegion {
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

function parseAtlas(text: string): { pageNames: string[]; regions: Record<string, ParsedRegion> } {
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

/** Cocos Creator serializes skins as {skinName: {slot: {att: {...}}}} whereas Spine 3.8 expects an array. */
function normalizeSkins(skelJson: any): any {
  if (!skelJson || Array.isArray(skelJson.skins) || !skelJson.skins || typeof skelJson.skins !== 'object') return skelJson;
  interface NormalizedAttachment { type: string; [key: string]: unknown }
  interface NormalizedSkin { name: string; attachments: { [slot: string]: { [att: string]: NormalizedAttachment } } }
  const skinsObj = skelJson.skins as { [skin: string]: { [slot: string]: { [att: string]: { [key: string]: unknown } } } };
  const list: NormalizedSkin[] = [];
  for (const [name, slotMap] of Object.entries(skinsObj)) {
    const attachments: NormalizedSkin['attachments'] = {};
    for (const [slotName, byName] of Object.entries(slotMap || {})) {
      attachments[slotName] = {};
      for (const [attName, raw] of Object.entries(byName || {})) {
        const obj = raw && typeof raw === 'object' ? raw : {};
        attachments[slotName][attName] = { type: String(obj.type || 'region'), ...obj };
      }
    }
    list.push({ name, attachments });
  }
  return { ...skelJson, skins: list };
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
        att.region = region;
        if (att instanceof S.RegionAttachment) {
          att.setRegion(region);
          att.updateOffset?.();
        }
      }
    }
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`立绘图片加载失败：${src}`));
    img.src = src;
  });
}

function drawTexturedTriangle(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  sx0: number, sy0: number,
  sx1: number, sy1: number,
  sx2: number, sy2: number,
  dx0: number, dy0: number,
  dx1: number, dy1: number,
  dx2: number, dy2: number,
) {
  const denom = sx0 * (sy1 - sy2) + sx1 * (sy2 - sy0) + sx2 * (sy0 - sy1);
  if (Math.abs(denom) < 1e-6) return;
  const cx = (dx0 + dx1 + dx2) / 3, cy = (dy0 + dy1 + dy2) / 3;
  const expand = (x: number, y: number) => {
    const dx = x - cx, dy = y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [x + (dx / len) * 0.6, y + (dy / len) * 0.6];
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
  uvs: Float32Array;
  triangles: number[];
  alpha: number;
}

class SpineCanvasRuntime {
  skel: any;
  state: any;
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
      newPointAttachment: (_skin: any, name: string) => (S.PointAttachment ? new S.PointAttachment(name) : null),
    };
    const normalized = normalizeSkins(skelJson);
    // The vendored 3.8 JSON reader only logs on non-3.8 version strings and never branches on it.
    const compatible = normalized?.skeleton ? { ...normalized, skeleton: { ...normalized.skeleton, spine: '3.8.99' } } : normalized;
    const skelData = new S.SkeletonJson(loader).readSkeletonData(compatible);
    applyRegions(skelData, regions);
    this.skel = new S.Skeleton(skelData);
    this.skel.setToSetupPose();
    this.state = new S.AnimationState(new S.AnimationStateData(skelData));
    this.state.data.defaultMix = 0.15;
    this.images = images;
    this.skel.updateWorldTransform();
  }

  setAnimation(name: string) {
    if (!name || name === this.trackNames[0]) return;
    if (!this.skel?.data?.findAnimation(name)) return;
    const entry = this.state.setAnimation(0, name, true);
    if (entry) entry.mixDuration = 0.15;
    this.trackNames[0] = name;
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
      return { verts: Float32Array.from(this.tempVerts.subarray(0, 8)), page: region.page, uvs, triangles: [0, 1, 2, 0, 2, 3], alpha: slot.color ? slot.color.a : 1 };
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

  // The vendored pixi-flavored spine-core matrix already outputs Y-down screen coordinates.
  draw(ctx: CanvasRenderingContext2D, ox: number, oy: number, k: number) {
    const drawOrder = this.skel.drawOrder || [];
    const computed: Array<{ slot: any; data: ComputedSlot | null; isClip: boolean }> = [];
    for (let i = 0; i < drawOrder.length; i++) {
      const slot = drawOrder[i];
      const att = slot.getAttachment ? slot.getAttachment() : slot.attachment;
      const isClip = Boolean(att && att instanceof S.ClippingAttachment);
      computed.push({ slot, data: att && !isClip ? this.computeSlot(slot) : null, isClip });
    }
    const popIndices: number[] = [];
    let clipDepth = 0;
    for (let i = 0; i < drawOrder.length; i++) {
      while (popIndices.length && popIndices[popIndices.length - 1] === i) {
        ctx.restore(); popIndices.pop(); clipDepth--;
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
            ctx.closePath(); ctx.clip();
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
      for (let t = 0; t + 2 < data.triangles.length; t += 3) {
        const i0 = data.triangles[t] * 2, i1 = data.triangles[t + 1] * 2, i2 = data.triangles[t + 2] * 2;
        drawTexturedTriangle(
          ctx, img,
          data.uvs[i0] * img.naturalWidth, data.uvs[i0 + 1] * img.naturalHeight,
          data.uvs[i1] * img.naturalWidth, data.uvs[i1 + 1] * img.naturalHeight,
          data.uvs[i2] * img.naturalWidth, data.uvs[i2 + 1] * img.naturalHeight,
          ox + data.verts[i0] * k, oy + data.verts[i0 + 1] * k,
          ox + data.verts[i1] * k, oy + data.verts[i1 + 1] * k,
          ox + data.verts[i2] * k, oy + data.verts[i2 + 1] * k,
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
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        found = true;
      }
    }
    return found ? { minX, maxX, minY, maxY } : null;
  }
}

const spineBundleCache = new Map<string, Promise<{ json: any; atlasText: string; images: HTMLImageElement[] }>>();

function assetUrl(assetRoot: string, rel: string): string {
  const cleanRoot = assetRoot.endsWith('/') ? assetRoot : `${assetRoot}/`;
  return `${cleanRoot}${rel.split('/').map(encodeURIComponent).join('/')}`;
}

async function fetchSpineBundle(model: any, assetRoot: string) {
  const cpath = String(model.cocosPath || String(model.file || '').replace(/^spine:/, '') || '').trim();
  if (!cpath) throw new Error('模型缺少路径信息。');
  const cached = spineBundleCache.get(cpath);
  if (cached) return cached;

  const promise = (async () => {
    const cleanRoot = assetRoot.endsWith('/') ? assetRoot : `${assetRoot}/`;
    const apiBase = cleanRoot.replace(/library\/?$/, 'api/media-resolve');
    const res = await fetch(`${apiBase}?k=spine&u=${encodeURIComponent(cpath)}`);
    const body: any = await res.json();
    if (!res.ok || !body.file) throw new Error(body.error || '立绘模型解析失败。');

    const [jsonRes, atlasRes] = await Promise.all([
      fetch(assetUrl(cleanRoot, body.file)),
      fetch(assetUrl(cleanRoot, body.atlas)),
    ]);
    if (!jsonRes.ok || !atlasRes.ok) throw new Error('立绘模型文件读取失败。');
    const json = await jsonRes.json();
    const atlasText = await atlasRes.text();
    const pageRels: string[] = Array.isArray(body.pages) ? body.pages : [];
    const images = await Promise.all(pageRels.map(rel => loadImage(assetUrl(cleanRoot, rel))));
    return { json, atlasText, images };
  })();

  spineBundleCache.set(cpath, promise);
  promise.catch(() => { spineBundleCache.delete(cpath); });
  return promise;
}

/** Player mounted by the shell on #role-portrait-motion / #motion-stage for model-backed portrait slots. */
export class SapphirerSpinePlayer {
  private host: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private runtime: SpineCanvasRuntime | null = null;
  private raf = 0;
  private last = 0;
  private destroyed = false;
  private defaultAnimation = '';
  private currentAnimation = '';
  private resizeObs: ResizeObserver | null = null;
  animations: string[] = [];

  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'sapp-spine-canvas';
    this.canvas.style.cssText = 'width:100%;height:100%;display:block;';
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
    const w = Math.max(200, Math.round((rect.width || 480) * dpr));
    const h = Math.max(200, Math.round((rect.height || 560) * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
  }

  async load(model: any, options: { animation?: string; assetRoot?: string } = {}) {
    const assetRoot = options.assetRoot || '/library/';
    const bundle = await fetchSpineBundle(model, assetRoot);
    if (this.destroyed) return;
    const parsed = parseAtlas(bundle.atlasText);
    const runtime = new SpineCanvasRuntime(bundle.json, parsed.regions, bundle.images);
    this.animations = bundle.json?.animations ? Object.keys(bundle.json.animations) : [];
    const requested = String(options.animation || model.defaultAnimation || '').trim();
    let initial = requested;
    if (!this.animations.includes(initial)) {
      if (this.animations.includes('effect1')) initial = 'effect1';
      else initial = this.animations[0] || '';
    }
    this.defaultAnimation = initial;
    this.runtime = runtime;
    if (initial) {
      runtime.setAnimation(initial);
      this.currentAnimation = initial;
    }
    runtime.advance(0.02);
    this.syncDropdowns();
    this.last = performance.now();
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private syncDropdowns() {
    if (!this.animations.length) return;
    const modalStage = document.getElementById('motion-stage');
    const selects: HTMLSelectElement[] = [];
    const a = document.getElementById('animation-select');
    if (modalStage && modalStage.contains(this.canvas) && a instanceof HTMLSelectElement) selects.push(a);
    const b = document.getElementById('inline-animation-select');
    if (b instanceof HTMLSelectElement && this.canvas.isConnected) selects.push(b);
    for (const select of selects) {
      const currentValues = Array.from(select.options).map(o => o.value);
      const same = currentValues.length === this.animations.length && this.animations.every(v => currentValues.includes(v));
      if (!same) {
        select.replaceChildren();
        for (const name of this.animations) {
          const opt = document.createElement('option');
          opt.value = name; opt.textContent = name;
          select.append(opt);
        }
      }
      select.disabled = false;
      select.value = this.currentAnimation || this.defaultAnimation;
    }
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
      const k = Math.min((w * 0.88) / (b.maxX - b.minX || 1), (h * 0.9) / (b.maxY - b.minY || 1));
      const ox = w / 2 - ((b.minX + b.maxX) / 2) * k;
      const oy = (h - (b.maxY - b.minY) * k) / 2 - b.minY * k;
      this.runtime.draw(this.ctx, ox, oy, k);
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  setAnimation(name: string) {
    if (!this.runtime) return;
    const target = name && this.animations.includes(name) ? name : (name || this.defaultAnimation);
    this.runtime.setAnimation(target);
    this.currentAnimation = target;
    this.syncDropdowns();
  }

  destroy() {
    this.destroyed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.canvas.remove();
    this.runtime = null;
  }
}
