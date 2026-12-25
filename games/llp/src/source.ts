import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { runUnity } from './unity.ts';
import type { AdvMap } from './manifest.ts';

export const sha = (text: string, len = 24) => createHash('sha256').update(text).digest('hex').slice(0, len);

export function writeAtomic(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJsonFile<T = any>(file: string, fallback: T | null = null): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonFile(file: string, data: any) {
  writeAtomic(file, JSON.stringify(data));
}

export function linkOrCopy(src: string, dest: string) {
  if (path.resolve(src) === path.resolve(dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size === fs.statSync(src).size) return;
  const tmp = dest + '.link-' + randomBytes(3).toString('hex');
  try { fs.linkSync(src, tmp); }
  catch {
    try { fs.copyFileSync(src, tmp); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  }
  fs.renameSync(tmp, dest);
}

const inflight = new Map<string, Promise<string>>();

/** Download bundle/raw mp4 from anonymous CDN with retry & integrity check (cached & atomic). */
export async function ensureBundle(
  root: string,
  url: string,
  fetchResource: (url: string, init?: any) => Promise<Response>,
  options: { raw?: boolean } = {},
): Promise<string> {
  if (!url || !/^https:\/\//.test(url)) throw new Error('资源 bundle 地址无效。');
  const raw = options.raw || url.toLowerCase().endsWith('.mp4');
  const file = path.join(root, 'cache/unity-bundles', sha(url, 32) + (raw ? '.mp4' : '.bundle'));
  const validCached = (p: string) => {
    if (!fs.existsSync(p)) return false;
    const size = fs.statSync(p).size;
    if (size < 64) return false;
    const fd = fs.openSync(p, 'r');
    try {
      const head = Buffer.alloc(12);
      fs.readSync(fd, head, 0, 12, 0);
      if (raw) return head.subarray(4, 8).toString('latin1') === 'ftyp';
      return head.subarray(0, 7).toString('latin1') === 'UnityFS';
    } finally { fs.closeSync(fd); }
  };
  if (validCached(file)) return file;
  try { fs.unlinkSync(file); } catch { /* ignore */ }

  const key = (raw ? 'raw:' : 'bundle:') + url;
  if (inflight.has(key)) return inflight.get(key)!;
  const promise = (async () => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchResource(url, { signal: AbortSignal.timeout(300000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const magicOk = raw
          ? buf.length > 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp'
          : buf.length > 64 && buf.subarray(0, 7).toString('latin1') === 'UnityFS';
        if (!magicOk) throw new Error(`返回内容不是有效的 ${raw ? 'MP4' : 'UnityFS'}（${buf.length}B）`);
        writeAtomic(file, buf);
        return file;
      } catch (error: any) {
        lastError = error;
        if (attempt < 2) await new Promise(r => setTimeout(r, 900 * (attempt + 1)));
      }
    }
    throw new Error('资源包下载失败：' + (lastError?.message || lastError));
  })().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export const BGM_TRACKS: Array<{ name: string; label: string }> = [
  { name: 'FortBGM', label: '砂嵐の下（基地）' },
  { name: 'FortBGMNight', label: '基地の夜' },
  { name: 'FortBGM2', label: '交響曲第5番' },
  { name: 'FortBGM3', label: 'ピアノソナタ第14番' },
  { name: 'HalloweenBGM', label: 'ハロウィン祭' },
  { name: 'FortBGM4', label: 'Jingle Bells' },
  { name: 'ArenaBGM', label: 'Arena' },
  { name: 'BattleBGM', label: 'Battle' },
  { name: 'CityBGM', label: 'City' },
  { name: 'DefenseBGM', label: 'Defense' },
  { name: 'KingtrialBGM', label: 'King Trial' },
  { name: 'LoginBGM', label: 'Login（OP主題）' },
  { name: 'MarketBGM', label: 'Market' },
  { name: 'MazeBGM', label: 'Maze（ダンジョン）' },
  { name: 'SlgBGM', label: 'SLG' },
  { name: 'SportBGM', label: 'Sport' },
  { name: 'TunnelBGM', label: 'Tunnel（地下坑道）' },
];

const safeName = (s: string) => String(s).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120);

export class Source {
  root: string;
  fetchResource: (url: string, init?: any) => Promise<Response>;
  libraryDir: string;
  advMap: AdvMap | null = null;
  advMapMtime = 0;
  resolvedCache = new Map<string, any>();
  audioBatchInflight = new Map<string, Promise<void>>();

  constructor(root: string, fetchResource: (url: string, init?: any) => Promise<Response>) {
    this.root = root;
    this.fetchResource = fetchResource;
    this.libraryDir = path.join(root, 'library');
  }

  getAdvMap(): AdvMap {
    const file = path.join(this.root, 'metadata/adv-map.json');
    const st = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    if (!this.advMap || st !== this.advMapMtime) {
      const data = readJsonFile<AdvMap>(file);
      if (!data) throw new Error('尚未生成资源索引（metadata/adv-map.json），请先同步目录。');
      this.advMap = data;
      this.advMapMtime = st;
    }
    return this.advMap!;
  }

  rel(file: string): string {
    return path.relative(this.libraryDir, file).split(path.sep).join('/');
  }

  mediaPath(sub: string, filename: string): string {
    const target = path.join(this.libraryDir, 'media', sub, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  }

  private cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.resolvedCache.get(key);
    if (hit !== undefined) return hit instanceof Promise ? hit : Promise.resolve(hit);
    const p = fn().then(result => { this.resolvedCache.set(key, result); return result; })
      .catch(err => { this.resolvedCache.delete(key); throw err; });
    this.resolvedCache.set(key, p);
    return p;
  }

  private runOp(item: any, timeoutMs = 300000): Promise<any> {
    return runUnity(this.root, { command: 'media', ...item }, timeoutMs);
  }

  /** Convert ShipVideo raw MP4 into alpha WebM + RGBA poster PNG (cached on disk). */
  private async getShipWebm(videoId: string, rawUrl: string): Promise<{ webm: string; poster: string }> {
    const webmAbs = this.mediaPath('portrait', `shipvideo_${safeName(videoId)}.webm`);
    const posterAbs = this.mediaPath('portrait', `shipvideo_${safeName(videoId)}.png`);
    if (fs.existsSync(webmAbs) && fs.statSync(webmAbs).size > 1024 && fs.existsSync(posterAbs) && fs.statSync(posterAbs).size > 512) {
      return { webm: this.rel(webmAbs), poster: this.rel(posterAbs) };
    }
    const rawFile = await ensureBundle(this.root, rawUrl, this.fetchResource, { raw: true });
    await this.runOp({ op: 'ship_video', mp4: rawFile, outWebm: webmAbs, outPoster: posterAbs }, 420000);
    return { webm: this.rel(webmAbs), poster: this.rel(posterAbs) };
  }

  private async getFightPng(id: string): Promise<{ file: string; width: number; height: number }> {
    const adv = this.getAdvMap();
    const url = adv.fightBig[String(id)];
    if (!url) throw new Error('未找到静态立绘：' + id);
    const out = this.mediaPath('portrait', `fight_${safeName(String(id))}.png`);
    if (fs.existsSync(out) && fs.statSync(out).size > 100) return { file: this.rel(out), width: 512, height: 512 };
    const bundle = await ensureBundle(this.root, url, this.fetchResource);
    const res = await this.runOp({ op: 'texture', bundle, name: `${id}.png`, out, allowFallback: false });
    return { file: this.rel(res.out), width: res.width, height: res.height };
  }

  private findClipFile(bank: string, stemLower: string): string | null {
    const dir = path.join(this.root, 'cache/clips', bank);
    let entries: string[] = [];
    try { entries = fs.readdirSync(dir); } catch { return null; }
    for (const fn of entries) {
      if (!fn.toLowerCase().endsWith('.m4a')) continue;
      const st = fn.slice(0, -4).toLowerCase();
      if (st === stemLower) {
        const full = path.join(dir, fn);
        try { if (fs.statSync(full).size > 64) return full; } catch { /* ignore */ }
      }
    }
    return null;
  }

  private async extractAudio(bank: string, stem: string, out: string): Promise<{ file: string; bank: string } | null> {
    const adv = this.getAdvMap();
    const stemLower = stem.toLowerCase();
    if (!adv.audioBanks[bank]?.[stemLower]) return null;
    const existing = this.findClipFile(bank, stemLower);
    if (existing) {
      linkOrCopy(existing, out);
      return { file: this.rel(out), bank };
    }
    const bundleUrl = adv.audioBanks[bank][stemLower];
    const lockKey = `${bank}|${bundleUrl}`;
    let inflight = this.audioBatchInflight.get(lockKey);
    if (!inflight) {
      inflight = (async () => {
        const bundle = await ensureBundle(this.root, bundleUrl, this.fetchResource);
        const outDir = path.join(this.root, 'cache/clips', bank);
        await this.runOp({ op: 'audio_batch', bundle, outDir }, 240000);
      })();
      this.audioBatchInflight.set(lockKey, inflight);
      inflight.finally(() => { if (this.audioBatchInflight.get(lockKey) === inflight) this.audioBatchInflight.delete(lockKey); }).catch(() => {});
    }
    await inflight;
    const extracted = this.findClipFile(bank, stemLower);
    if (extracted) {
      linkOrCopy(extracted, out);
      return { file: this.rel(out), bank };
    }
    return null;
  }

  async resolve(kind: string, u: string, extra: { variant?: string } = {}): Promise<any> {
    u = String(u || '').trim();
    if (!u || u.length > 200 || u.includes('..')) throw new Error('无效的资源参数。');
    const adv = this.getAdvMap();

    if (kind === 'actor' || kind === 'portrait') {
      const variant = String(extra.variant || '');
      const key = `actor|${u.toLowerCase()}|${variant.toLowerCase()}`;
      return this.cached(key, async () => {
        // Explicit prefixes: v:<ShipVideoID>, f:<FightBigHeadID>; bare numeric uses NPCID mapping.
        if (u.startsWith('v:')) {
          const vid = u.slice(2);
          const rawUrl = adv.shipVideo[vid];
          if (!rawUrl) throw new Error('未找到立绘视频：' + vid);
          try {
            const v = await this.getShipWebm(vid, rawUrl);
            return { file: v.poster, video: v.webm, kind: 'video', width: 1000, height: 750 };
          } catch (err: any) {
            const fb = await this.getFightPng(variant || vid);
            return { ...fb, kind: 'image', videoError: err?.message || String(err) };
          }
        }
        if (u.startsWith('f:')) {
            const fb = await this.getFightPng(u.slice(2));
            return { ...fb, kind: 'image' };
        }
        const av = (adv.actors || {})[u];
        if (av?.kind === 'video' && adv.shipVideo[av.id]) {
          try {
            const v = await this.getShipWebm(av.id, adv.shipVideo[av.id]);
            return { file: v.poster, video: v.webm, kind: 'video', width: 1000, height: 750 };
          } catch {
            const roleId = (adv.actorStatic || {})[u];
            if (!roleId) throw new Error('立绘视频转换失败且无静态立绘：' + u);
            const fb = await this.getFightPng(roleId);
            return { ...fb, kind: 'image' };
          }
        }
        const staticId = av?.id || (adv.actorStatic || {})[u] || (adv.fightBig[u] ? u : '');
        if (!staticId) throw new Error('未找到立绘角色：' + u);
        const fb = await this.getFightPng(staticId);
        return { ...fb, kind: 'image' };
      });
    }

    if (kind === 'icon') {
      return this.cached(`icon|${u.toLowerCase()}`, async () => {
        if (!adv.avatarIconUrl) throw new Error('头像 bundle 未索引。');
        const out = this.mediaPath('icon', `icon_${safeName(u)}.png`);
        if (!fs.existsSync(out) || fs.statSync(out).size < 64) {
          const bundle = await ensureBundle(this.root, adv.avatarIconUrl, this.fetchResource);
          await this.runOp({ op: 'texture', bundle, name: `${u}.png`, out, allowFallback: false });
        }
        return { file: this.rel(out) };
      });
    }

    if (kind === 'ev' || kind === 'cg') {
      return this.cached(`${kind}|${u.toLowerCase()}`, async () => {
        let bundleUrl = '';
        let texName = u;
        let outName = safeName(u) + '.png';
        if (u.startsWith('meet:')) {
          const sid = u.slice(5);
          bundleUrl = adv.shipMeet[sid] || '';
          texName = sid;
          outName = `meet_${safeName(sid)}.png`;
        } else if (u.startsWith('fight:')) {
          return this.getFightPng(u.slice(6));
        } else if (u.startsWith('rescue:')) {
          const key = u.slice(7).toLowerCase();
          bundleUrl = adv.rescue[key] || '';
          texName = key;
          outName = `rescue_${safeName(key)}.png`;
        } else if (u.startsWith('bg:')) {
          const key = u.slice(3).toLowerCase();
          bundleUrl = adv.bgMap[key] || '';
          texName = key;
          outName = `bg_${safeName(key)}.png`;
        } else if (adv.shipMeet[u]) {
          bundleUrl = adv.shipMeet[u];
          texName = u;
          outName = `meet_${safeName(u)}.png`;
        } else {
          bundleUrl = adv.bgMap[u.toLowerCase()] || '';
          outName = `bg_${safeName(u.toLowerCase())}.png`;
        }
        if (!bundleUrl) throw new Error('未找到 CG 图像：' + u);
        const out = this.mediaPath('cg', outName);
        if (fs.existsSync(out) && fs.statSync(out).size > 128) return { file: this.rel(out), kind: 'image' };
        const bundle = await ensureBundle(this.root, bundleUrl, this.fetchResource);
        const res = await this.runOp({ op: 'texture', bundle, name: texName, out, allowFallback: false });
        return { file: this.rel(res.out), width: res.width, height: res.height, kind: 'image' };
      });
    }

    if (kind === 'bg') {
      const key = `bg|${u.toLowerCase()}`;
      return this.cached(key, async () => {
        if (u.startsWith('shipbg:')) {
          const n = u.slice(7);
          const url = adv.shipBg[n];
          if (!url) throw new Error('未找到舰船背景：' + u);
          const out = this.mediaPath('bg', `shipbg_${safeName(n)}.png`);
          if (!fs.existsSync(out)) {
            const bundle = await ensureBundle(this.root, url, this.fetchResource);
            const res = await this.runOp({ op: 'texture', bundle, name: `${n}.jpg`, out, allowFallback: true });
            return { file: this.rel(res.out), width: res.width, height: res.height };
          }
          return { file: this.rel(out) };
        }
        const url = adv.bgMap[u.toLowerCase()];
        if (!url) throw new Error('未找到背景：' + u);
        const out = this.mediaPath('bg', `bg_${safeName(u.toLowerCase())}.png`);
        if (fs.existsSync(out) && fs.statSync(out).size > 64) return { file: this.rel(out) };
        const bundle = await ensureBundle(this.root, url, this.fetchResource);
        const res = await this.runOp({ op: 'texture', bundle, name: u, out, allowFallback: false });
        return { file: this.rel(res.out), width: res.width, height: res.height };
      });
    }

    if (kind === 'bgm' || kind === 'se') {
      const stem = u.replace(/\.(ogg|mp3|wav|m4a)$/i, '');
      const key = `${kind}|${stem.toLowerCase()}`;
      return this.cached(key, async () => {
        const out = this.mediaPath(kind, `${safeName(stem)}.m4a`);
        for (const bank of ['sound_jp', 'sound_cn']) {
          const r = await this.extractAudio(bank, stem, out);
          if (r) return { ...r, label: stem };
        }
        throw new Error('未找到音轨：' + stem);
      });
    }

    if (kind === 'voice') {
      const key = `voice|${u}`;
      return this.cached(key, async () => {
        let stem = u;
        let banks: string[];
        if (u.startsWith('d:')) {
          stem = u.slice(2);
          banks = ['dialog_jp', 'dialog_cn', 'dialog_cn2'];
        } else if (u.startsWith('s:')) {
          stem = u.slice(2);
          banks = ['ship_jp', 'ship_cn'];
        } else {
          banks = ['dialog_jp', 'dialog_cn', 'dialog_cn2'];
        }
        const out = this.mediaPath('voice', `${safeName(u.replace(':', '_'))}.m4a`);
        const errors: string[] = [];
        for (const bank of banks) {
          if (!adv.audioBanks[bank]?.[stem.toLowerCase()]) continue;
          try {
            const r = await this.extractAudio(bank, stem, out);
            if (r) return { ...r, tag: u };
          } catch (e: any) { errors.push(`${bank}: ${e?.message || e}`); }
        }
        throw new Error(`语音下载失败（${u}）${errors.length ? '：' + errors[0] : ''}`);
      });
    }

    if (kind === 'video') {
      const hit = adv.videos[u.toLowerCase()];
      if (!hit) throw new Error('未找到视频资源：' + u);
      return this.cached(`video|${u.toLowerCase()}`, async () => {
        const out = this.mediaPath('video', safeName(hit.file));
        if (!fs.existsSync(out) || fs.statSync(out).size < 1024) {
          const src = await ensureBundle(this.root, hit.url, this.fetchResource, { raw: true });
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.copyFileSync(src, out);
        }
        return { file: this.rel(out) };
      });
    }

    throw new Error('不支持的资源类型：' + kind);
  }
}

const sources = new Map<string, Source>();
export function getSource(root: string, fetchResource: (url: string, init?: any) => Promise<Response>): Source {
  let s = sources.get(root);
  if (!s || (fetchResource && s.fetchResource !== fetchResource)) {
    s = new Source(root, fetchResource);
    sources.set(root, s);
  }
  return s;
}
