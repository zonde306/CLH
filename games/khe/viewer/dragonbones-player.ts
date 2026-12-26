import type { AnyMap } from '../src/types.ts';

interface Mat { a: number; b: number; c: number; d: number; tx: number; ty: number }

function composeMat(p: Mat, m: Mat): Mat {
  return {
    a: p.a * m.a + p.c * m.b,
    b: p.b * m.a + p.d * m.b,
    c: p.a * m.c + p.c * m.d,
    d: p.b * m.c + p.d * m.d,
    tx: p.a * m.tx + p.c * m.ty + p.tx,
    ty: p.b * m.tx + p.d * m.ty + p.ty
  };
}

function trsToMat(x: number, y: number, skX: number, skY: number, scX: number, scY: number): Mat {
  const d2r = Math.PI / 180;
  const rx = skY * d2r;
  const ry = skX * d2r;
  return {
    a: scX * Math.cos(rx),
    b: scX * Math.sin(rx),
    c: -scY * Math.sin(ry),
    d: scY * Math.cos(ry),
    tx: x,
    ty: y
  };
}

function framePose(t: AnyMap) {
  const x = Number(t?.x || 0);
  const y = Number(t?.y || 0);
  const skX = Number(t?.skX || 0);
  const skY = t?.skY != null ? Number(t.skY) : skX;
  const scX = t?.scX != null ? Number(t.scX) : 1;
  const scY = t?.scY != null ? Number(t.scY) : 1;
  return { x, y, skX, skY, scX, scY };
}

function easeFactor(t: number, easing: unknown): number {
  if (easing === null) return 0;
  if (typeof easing !== 'number' || easing === 0) return t;
  const abs = Math.abs(easing);
  const exp = Math.min(3, 1 + abs);
  if (easing > 0) return Math.pow(t, exp);
  return 1 - Math.pow(1 - t, exp);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图片加载失败：${src}`));
    img.src = src;
  });
}

async function fetchJsonFirst(urls: string[]): Promise<AnyMap> {
  let lastErr: unknown = null;
  for (const u of urls) {
    try {
      const r = await fetch(u, { cache: 'no-store' });
      if (!r.ok) continue;
      const j = await r.json();
      if (j && typeof j === 'object' && !j.error) return j as AnyMap;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('骨骼文件不可用');
}

function boneWorldMatrix(setupT: AnyMap, frames: AnyMap[] | undefined, posFrame: number): Mat {
  const sp = framePose(setupT || {});
  let pose = framePose({});
  if (frames && frames.length) {
    let idx = 0;
    let acc = 0;
    for (let i = 0; i < frames.length; i++) {
      const dur = Math.max(0, Number(frames[i].duration || 0));
      if (dur === 0) break;
      if (posFrame >= acc && posFrame < acc + dur) { idx = i; break; }
      acc += dur;
      idx = i;
    }
    // 重新精确计算当前关键帧起点
    acc = 0;
    for (let i = 0; i <= idx && i < frames.length; i++) {
      if (i === idx) break;
      acc += Math.max(0, Number(frames[i].duration || 0));
    }
    const cur = frames[idx];
    const dur = Number(cur.duration || 0);
    const curT = framePose(cur.transform || {});
    pose = curT;
    if (idx + 1 < frames.length && dur > 0 && posFrame > acc) {
      const next = frames[idx + 1];
      const nT = framePose(next.transform || {});
      const p = easeFactor(Math.min(1, (posFrame - acc) / dur), cur.tweenEasing);
      pose = {
        x: curT.x + (nT.x - curT.x) * p,
        y: curT.y + (nT.y - curT.y) * p,
        skX: curT.skX + (nT.skX - curT.skX) * p,
        skY: curT.skY + (nT.skY - curT.skY) * p,
        scX: curT.scX + (nT.scX - curT.scX) * p,
        scY: curT.scY + (nT.scY - curT.scY) * p
      };
    }
  }
  return trsToMat(sp.x + pose.x, sp.y + pose.y, sp.skX + pose.skX, sp.skY + pose.skY, sp.scX * pose.scX, sp.scY * pose.scY);
}

function slotDisplayIndex(slotDef: AnyMap, frames: AnyMap[] | undefined, posFrame: number): number {
  if (!frames || !frames.length) return Number(slotDef.displayIndex ?? 0);
  let cur = Number(frames[0].displayIndex ?? 0);
  let acc = 0;
  for (const f of frames) {
    const dur = Number(f.duration || 0);
    if (dur === 0) break;
    if (posFrame < acc + dur) {
      cur = Number(f.displayIndex ?? 0);
      return cur;
    }
    acc += dur;
    cur = Number(f.displayIndex ?? 0);
  }
  return cur;
}

export class KheDragonBonesPlayer {
  private container: HTMLElement;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private raf = 0;
  private destroyed = false;
  private arm: AnyMap | null = null;
  private texImg: HTMLImageElement | null = null;
  private subTex = new Map<string, AnyMap>();
  private boneTracks = new Map<string, AnyMap[]>();
  private slotTracks = new Map<string, AnyMap[]>();
  private skinSlots = new Map<string, AnyMap>();
  private slotDefs = new Map<string, AnyMap>();
  private orderedBones: AnyMap[] = [];
  private orderedSlots: AnyMap[] = [];
  private currentAnim: AnyMap | null = null;
  private animName = '';
  private startMs = 0;
  private frameRate = 24;
  private loadToken = 0;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  async load(item: AnyMap, opts: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.destroyLoopOnly();
    this.destroyed = false;
    const assetRoot = opts.assetRoot || './library/';
    const apiBase = assetRoot.replace(/\/library\/?$/, '/api/');
    const mod = String(item.modulstr || String(item.cdnBase || '').replace(/^.*figure\//, ''));
    const localDir = String(item.localDir || `res/figure/${mod}`);
    const localBase = `${assetRoot}${localDir}`;
    const apiFile = (file: string) => `${apiBase}skeleton-asset?modulstr=${encodeURIComponent(mod)}&file=${encodeURIComponent(file)}`;

    let ske: AnyMap;
    let texJson: AnyMap;
    try {
      [ske, texJson] = await Promise.all([
        fetchJsonFirst([`${localBase}/bones_ske.json`, apiFile('bones_ske.json')]),
        fetchJsonFirst([`${localBase}/bones_tex.json`, apiFile('bones_tex.json')])
      ]);
    } catch {
      // 无骨骼资源的守护灵等：降级绘制卡面头像（未实装预留宠物无头像时绘制占位卡）
      if (item.iconRel) {
        try {
          await this.renderStaticIcon(`${assetRoot}${item.iconRel}`, token);
          return;
        } catch { /* fall through to placeholder card */ }
      }
      if (token !== this.loadToken || this.destroyed) return;
      this.renderPlaceholderCard(String(item.label || item.name || mod));
      return;
    }
    if (token !== this.loadToken || this.destroyed) return;

    const arm = (ske.armature || [])[0] as AnyMap | undefined;
    if (!arm) throw new Error('骨骼数据缺少 armature');
    const texImg = await this.loadAtlasImage(localBase, apiFile('bones_tex.png'), texJson, apiBase, mod);
    if (token !== this.loadToken || this.destroyed) return;

    this.arm = arm;
    this.texImg = texImg;
    this.frameRate = Number(arm.frameRate || ske.frameRate || 24) || 24;

    this.subTex.clear();
    for (const st of (texJson.SubTexture || []) as AnyMap[]) this.subTex.set(String(st.name), st);
    this.skinSlots.clear();
    const skin = (arm.skin || [])[0] as AnyMap | undefined;
    for (const ss of ((skin?.slot || []) as AnyMap[])) this.skinSlots.set(String(ss.name), ss);
    this.slotDefs.clear();
    for (const sd of ((arm.slot || []) as AnyMap[])) this.slotDefs.set(String(sd.name), sd);

    // 骨骼拓扑排序（父先于子）
    const allBones = (arm.bone || []) as AnyMap[];
    const byName = new Map(allBones.map(b => [String(b.name), b]));
    const visited = new Set<string>();
    const ordered: AnyMap[] = [];
    const visit = (b: AnyMap) => {
      const name = String(b.name);
      if (visited.has(name)) return;
      visited.add(name);
      if (b.parent && byName.has(String(b.parent))) visit(byName.get(String(b.parent))!);
      ordered.push(b);
    };
    for (const b of allBones) visit(b);
    this.orderedBones = ordered;

    this.orderedSlots = [...((arm.slot || []) as AnyMap[])].sort((a, b) => {
      const za = a.z != null ? Number(a.z) : -1;
      const zb = b.z != null ? Number(b.z) : -1;
      return za - zb;
    });

    const anims = (arm.animation || []) as AnyMap[];
    const want = opts.animation || String(item.defaultAnimation || 's');
    const chosen = anims.find(a => a.name === want) || anims.find(a => a.name === 's') || anims[0];
    if (chosen) this.applyAnimation(chosen);

    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:100%;height:100%;display:block;';
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.container.replaceChildren(canvas);
    this.container.hidden = false;
    this.startMs = performance.now();
    this.loop();
  }

  private async loadAtlasImage(localBase: string, apiFallback: string, texJson: AnyMap, apiBase: string, mod: string): Promise<HTMLImageElement> {
    const candidates = [`${localBase}/bones_tex.png`, apiFallback];
    const imgPath = String(texJson.imagePath || '').split('/').pop();
    if (imgPath && imgPath !== 'bones_tex.png') {
      candidates.push(`${localBase}/${imgPath}`, `${apiBase}skeleton-asset?modulstr=${encodeURIComponent(mod)}&file=${encodeURIComponent(imgPath)}`);
    }
    let lastErr: unknown = null;
    for (const u of candidates) {
      try { return await loadImage(u); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('图集加载失败');
  }

  private async renderStaticIcon(src: string, token: number): Promise<void> {
    const img = await loadImage(src);
    if (token !== this.loadToken || this.destroyed) return;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:100%;height:100%;display:block;object-fit:contain;';
    const draw = () => {
      if (this.destroyed || !this.canvas) return;
      const w = canvas.clientWidth || 400;
      const h = canvas.clientHeight || 400;
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const ctx = this.ctx;
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const k = Math.min(w / img.naturalWidth, h / img.naturalHeight);
      ctx.drawImage(img, (w - img.naturalWidth * k) / 2, (h - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k);
      this.raf = requestAnimationFrame(draw);
    };
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.container.replaceChildren(canvas);
    this.container.hidden = false;
    draw();
  }

  private renderPlaceholderCard(label: string): void {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:100%;height:100%;display:block;';
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.container.replaceChildren(canvas);
    this.container.hidden = false;
    const draw = () => {
      if (this.destroyed || !this.canvas) return;
      const w = canvas.clientWidth || 400;
      const h = canvas.clientHeight || 400;
      const dpr = window.devicePixelRatio || 1;
      const bw = Math.max(2, Math.round(w * dpr));
      const bh = Math.max(2, Math.round(h * dpr));
      if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
      const ctx = this.ctx;
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#2a1a2e');
      g.addColorStop(1, '#1e1b4b');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = 'rgba(244,114,182,0.35)';
      ctx.lineWidth = 2;
      ctx.strokeRect(14, 14, w - 28, h - 28);
      ctx.fillStyle = '#f9a8d4';
      ctx.font = `600 ${Math.round(Math.min(w, h) * 0.065)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(label, w / 2, h / 2 - 10);
      ctx.fillStyle = '#cbd5e1';
      ctx.font = `${Math.round(Math.min(w, h) * 0.038)}px sans-serif`;
      ctx.fillText('该角色暂无公开立绘资源（预留未实装）', w / 2, h / 2 + Math.round(Math.min(w, h) * 0.07));
    };
    draw();
  }

  private applyAnimation(anim: AnyMap): void {
    this.currentAnim = anim;
    this.animName = String(anim.name || 's');
    this.boneTracks.clear();
    for (const bt of ((anim.bone || []) as AnyMap[])) this.boneTracks.set(String(bt.name), bt.frame || []);
    this.slotTracks.clear();
    for (const st of ((anim.slot || []) as AnyMap[])) this.slotTracks.set(String(st.name), st.frame || []);
    this.startMs = performance.now();
  }

  setAnimation(name: string): void {
    if (!this.arm) return;
    const anims = (this.arm.animation || []) as AnyMap[];
    const found = anims.find(a => a.name === name);
    if (found) this.applyAnimation(found);
  }

  getAnimationName(): string { return this.animName; }

  private loop = (): void => {
    if (this.destroyed || !this.canvas || !this.ctx || !this.arm) return;
    try { this.drawFrame(); } catch { /* ignore transient draw error */ }
    this.raf = requestAnimationFrame(this.loop);
  };

  private drawFrame(): void {
    const canvas = this.canvas;
    const ctx = this.ctx;
    const arm = this.arm;
    const texImg = this.texImg;
    const anim = this.currentAnim;
    if (!canvas || !ctx || !arm || !texImg || !anim) return;
    const w = canvas.clientWidth || 480;
    const h = canvas.clientHeight || 480;
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.max(2, Math.round(w * dpr));
    const bh = Math.max(2, Math.round(h * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);

    const durFrames = Number(anim.duration || 1) || 1;
    const elapsedSec = ((performance.now() - this.startMs) / 1000);
    const posFrame = (elapsedSec * this.frameRate) % durFrames;

    const boneWorld = new Map<string, Mat>();
    for (const b of this.orderedBones) {
      const local = boneWorldMatrix(b.transform || {}, this.boneTracks.get(String(b.name)), posFrame);
      const parent = b.parent ? boneWorld.get(String(b.parent)) : undefined;
      const world = parent ? composeMat(parent, local) : local;
      boneWorld.set(String(b.name), world);
    }

    interface DrawQuad { st: AnyMap; q: Mat; lx0: number; ly0: number; sw: number; sh: number; pts: { x: number; y: number }[] }
    const quads: DrawQuad[] = [];
    for (const sd of this.orderedSlots) {
      const sName = String(sd.name);
      const di = slotDisplayIndex(sd, this.slotTracks.get(sName), posFrame);
      if (di < 0) continue;
      const skinSlot = this.skinSlots.get(sName);
      if (!skinSlot) continue;
      const displays = (skinSlot.display || []) as AnyMap[];
      const disp = displays[di] || displays[0];
      if (!disp || (disp.type && disp.type !== 'image')) continue;
      const pathName = String(disp.path || disp.name || sName);
      const st = this.subTex.get(pathName);
      if (!st) continue;
      const bwMat = boneWorld.get(String(sd.parent));
      if (!bwMat) continue;
      const dt = disp.transform || {};
      const dm = trsToMat(Number(dt.x || 0), Number(dt.y || 0), Number(dt.skX || 0), Number(dt.skY ?? dt.skX ?? 0), Number(dt.scX ?? 1), Number(dt.scY ?? 1));
      const q = composeMat(bwMat, dm);
      const fw = Number(st.frameWidth || st.width || 1);
      const fh = Number(st.frameHeight || st.height || 1);
      const fx = Number(st.frameX || 0);
      const fy = Number(st.frameY || 0);
      const sw = Number(st.width || 1);
      const sh = Number(st.height || 1);
      const px = Number(disp.pivot?.x || 0);
      const py = Number(disp.pivot?.y || 0);
      const lx0 = fx - px * fw;
      const ly0 = fy - py * fh;
      const lx1 = lx0 + sw;
      const ly1 = ly0 + sh;
      const corner = (cx: number, cy: number) => ({ x: q.a * cx + q.c * cy + q.tx, y: q.b * cx + q.d * cy + q.ty });
      quads.push({ st, q, lx0, ly0, sw, sh, pts: [corner(lx0, ly0), corner(lx1, ly0), corner(lx1, ly1), corner(lx0, ly1)] });
    }

    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const quad of quads) {
      for (const p of quad.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    let bboxW = maxX - minX;
    let bboxH = maxY - minY;
    if (!quads.length || !Number.isFinite(bboxW) || bboxW < 2 || bboxH < 2) {
      bboxW = texImg.naturalWidth || 512;
      bboxH = texImg.naturalHeight || 512;
      minX = -bboxW / 2;
      minY = -bboxH / 2;
    }
    const pad = Math.min(w, h) * 0.06;
    const scale = Math.min((w - pad * 2) / bboxW, (h - pad * 2) / bboxH);
    const ox = (w - bboxW * scale) / 2 - minX * scale;
    const oy = (h - bboxH * scale) / 2 - minY * scale;

    for (const quad of quads) {
      const m = quad.q;
      ctx.save();
      ctx.setTransform(
        dpr * scale * m.a, dpr * scale * m.b,
        dpr * scale * m.c, dpr * scale * m.d,
        dpr * (ox + m.tx * scale), dpr * (oy + m.ty * scale)
      );
      ctx.drawImage(
        texImg,
        Number(quad.st.x || 0), Number(quad.st.y || 0), quad.sw, quad.sh,
        quad.lx0, quad.ly0, quad.sw, quad.sh
      );
      ctx.restore();
    }
  }

  private destroyLoopOnly(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  destroy(): void {
    this.destroyed = true;
    this.loadToken++;
    this.destroyLoopOnly();
    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
      this.ctx = null;
    }
  }
}

