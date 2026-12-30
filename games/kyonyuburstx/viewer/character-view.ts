import { makeMediaResolver, assetUrl } from './spine-common.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export class KyonyuCatalogView {
  api: any;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  assetRoot: string;
  iconObserver: IntersectionObserver | null = null;
  cgObserver: IntersectionObserver | null = null;
  activeCharacter: any = null;
  portraitMeta: any = null;
  currentFace = '01';
  destroyed = false;
  cleanups: Array<() => void> = [];
  boundElements = new Set<HTMLElement>();

  constructor(api: any) {
    this.api = api;
    let u: URL;
    try { u = new URL(String(api.asset('') || '/library/'), location.href); } catch { u = new URL('/games/kyonyuburstx/library/', location.href); }
    const prefix = u.pathname.includes('/library') ? u.pathname.slice(0, u.pathname.indexOf('/library')) : u.pathname.replace(/\/api\/?.*$/, '');
    this.assetRoot = `${u.origin}${prefix || ''}/library/`;
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    this.iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.iconObserver?.unobserve(entry.target);
        const el = entry.target as HTMLImageElement;
        const uni = el.dataset.uni;
        if (!uni) continue;
        this.resolveMedia('icon', uni).then(res => {
          if (!this.destroyed && el.dataset.uni === uni && res?.file) el.src = assetUrl(this.assetRoot, res.file);
        }).catch(() => {});
      }
    }, { rootMargin: '250px' });
  }

  renderCatalog(host: HTMLElement, items: any[], { favorites, tab }: any = {}) {
    this.iconObserver?.disconnect();
    host.replaceChildren();
    for (const character of items) {
      const card = this.api.characterCard(character);
      const thumb = card.querySelector('.character-thumbnail');
      const caption = card.querySelector('.character-caption small');
      if (caption && character.id !== 'main') {
        const parts: string[] = [];
        if (character.storyCount) parts.push(`${character.storyCount} 篇剧情`);
        const hcgCount = (character.motions || []).filter((m: any) => m.kind !== 'standspine').length;
        const spCount = (character.motions || []).length - hcgCount;
        if (hcgCount) parts.push(`${hcgCount} 动态HCG`);
        if (spCount) parts.push(`${spCount} 动态立绘`);
        if ((character.voices || []).length) parts.push(`${character.voices.length} 语音`);
        caption.textContent = parts.join(' · ') || caption.textContent;
      }
      if (thumb) {
        if (character.id !== 'main') {
          const img = document.createElement('img');
          img.alt = character.name;
          img.loading = 'lazy';
          img.dataset.uni = String(character.iconKey || character.id);
          thumb.replaceChildren(img);
          this.iconObserver?.observe(img);
        } else {
          const span = document.createElement('span');
          span.className = 'thumbnail-placeholder';
          span.textContent = '全';
          thumb.replaceChildren(span);
        }
      }
      if (tab === 'favorites' || favorites?.has(character.id)) card.classList.add('is-favorite');
      host.append(card);
    }
  }

  setBusy(_busy: boolean) {}

  renderRole(character: any, _library: any) {
    if (this.destroyed) return;
    this.activeCharacter = character;
    queueMicrotask(() => { if (!this.destroyed) this.enhanceRole(character); });
  }

  private listen(el: HTMLElement, type: string, handler: (e: any) => void, capture = false) {
    el.addEventListener(type, handler, capture);
    this.cleanups.push(() => el.removeEventListener(type, handler, capture));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeCharacter = null;
    this.portraitMeta = null;
    this.iconObserver?.disconnect();
    this.cgObserver?.disconnect();
    for (const dispose of this.cleanups.splice(0)) { try { dispose(); } catch { /* ignore */ } }
    this.boundElements.clear();
  }

  private resolveCgItem(item: any): Promise<any> {
    if (!item) return Promise.reject(new Error('无 CG'));
    if (item.kind === 'hcg' || item.spineKey) {
      return this.resolveMedia('spine', item.spineKey || item.cgId).then(res => {
        item.file = res.skel;
        return res.skel;
      });
    }
    return this.resolveMedia('cg', item.tag, item.pack || '').then(res => {
      item.file = res.file;
      return res.file;
    });
  }

  private openImageModal(title: string, file: string) {
    if ($('image-title')) $('image-title').textContent = title;
    const img = $('cg-image') as HTMLImageElement | null;
    if (img) img.src = assetUrl(this.assetRoot, file);
    const dlg = $('image-dialog') as HTMLDialogElement | null;
    if (dlg && !dlg.open) dlg.showModal();
  }

  private faceLabels(meta: any): Array<{ key: string; label: string }> {
    const rev: Record<string, string> = {};
    for (const [emo, f] of Object.entries(meta?.emotions || {}) as Array<[string, string]>) {
      if (!rev[f] && !emo.startsWith('特殊')) rev[f] = emo;
    }
    return Object.keys(meta?.faces || {}).sort().map(k => ({ key: k, label: rev[k] ? `${rev[k]}` : k }));
  }

  private async renderRoleFace(face: string) {
    const meta = this.portraitMeta;
    const roleArt = $('role-art') as HTMLImageElement | null;
    if (!meta || !roleArt || this.destroyed) return;
    const resolved = meta.faces?.[face] ? face : (meta.defaultFace || '01');
    this.currentFace = resolved;
    const bodyImg = await new Promise<HTMLImageElement>((ok, bad) => {
      const im = new Image();
      im.onload = () => ok(im);
      im.onerror = () => bad(new Error('立绘本体加载失败'));
      im.src = assetUrl(this.assetRoot, meta.bodyFile);
    });
    if (this.activeCharacter?.id !== String(meta.group || this.activeCharacter?.id) && this.destroyed) return;
    const canvas = document.createElement('canvas');
    canvas.width = bodyImg.width;
    canvas.height = bodyImg.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bodyImg, 0, 0);
    const f = meta.faces?.[resolved];
    if (f && f.w && f.h) {
      const fImg = await new Promise<HTMLImageElement>((ok, bad) => {
        const im = new Image();
        im.onload = () => ok(im);
        im.onerror = () => bad(new Error('表情片加载失败'));
        im.src = assetUrl(this.assetRoot, f.file);
      });
      ctx.drawImage(fImg, f.x, f.y, f.w, f.h);
    }
    roleArt.src = canvas.toDataURL('image/webp', 0.94);
    roleArt.hidden = false;
    const flower = $('portrait-flower');
    if (flower) flower.hidden = true;
    const status = $('portrait-status');
    const labels = this.faceLabels(meta);
    const found = labels.find(x => x.key === resolved);
    if (status && found) status.textContent = `当前表情：${found.label}（${resolved}） · body + 表情差分实时合成`;
    const forms = $('portrait-forms');
    if (forms) {
      for (const b of Array.from(forms.querySelectorAll('button'))) {
        const on = (b as HTMLElement).dataset.faceKey === resolved;
        b.setAttribute('aria-selected', String(on));
        b.classList.toggle('active', on);
      }
    }
  }

  private enhancePortrait(character: any) {
    if (character.id === 'main') return;
    const gid = String(character.groupId || character.id);
    this.resolveMedia('portrait', gid).then(res => {
      if (this.destroyed || this.activeCharacter?.id !== character.id) return;
      this.portraitMeta = { ...res, group: gid };
      const forms = $('portrait-forms');
      if (forms) {
        forms.hidden = false;
        forms.dataset.characterId = character.id;
        forms.replaceChildren();
        for (const item of this.faceLabels(res)) {
          const b = document.createElement('button');
          b.type = 'button';
          b.setAttribute('role', 'tab');
          b.dataset.faceKey = item.key;
          b.textContent = item.label;
          b.title = `切换表情差分 ${item.key}`;
          b.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            this.renderRoleFace(item.key).catch(() => {});
          });
          forms.append(b);
        }
      }
      const initial = character.portraits?.[0]?.face && res.faces?.[character.portraits[0].face] ? character.portraits[0].face : (res.defaultFace || '01');
      return this.renderRoleFace(initial);
    }).catch(err => {
      console.warn('[kyonyuburstx] 立绘加载失败', gid, err?.message || err);
    });
  }

  enhanceRole(character: any) {
    if (this.destroyed || this.activeCharacter !== character) return;

    this.portraitMeta = null;
    this.enhancePortrait(character);

    const iconImg = $('role-icon') as HTMLImageElement | null;
    if (iconImg && character.id !== 'main') {
      const gid = String(character.iconKey || character.id);
      if (iconImg.dataset.kybIcon !== gid) {
        iconImg.dataset.kybIcon = gid;
        this.resolveMedia('icon', gid).then(res => {
          if (!this.destroyed && this.activeCharacter?.id === character.id && res?.file) iconImg.src = assetUrl(this.assetRoot, res.file);
        }).catch(() => {});
      }
    }

    // Static CG gallery
    this.cgObserver?.disconnect();
    this.cgObserver = null;
    const media = $('role-media');
    if (media) {
      const cg = character.cg || [];
      const children = Array.from(media.children);
      for (let i = 0; i < children.length; i++) {
        const btn = children[i] as HTMLButtonElement;
        if (!cg[i]) continue;
        btn.dataset.cgIndex = String(i);
        if (!btn.querySelector('img')) continue;
        this.cgObserver = this.cgObserver || new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this.cgObserver?.unobserve(entry.target);
            const b = entry.target as HTMLButtonElement;
            const idx = Number(b.dataset.cgIndex);
            const it = (this.activeCharacter?.cg || [])[idx];
            const targetImg = b.querySelector('img') as HTMLImageElement | null;
            if (!it || !targetImg) continue;
            this.resolveCgItem(it).then(file => {
              if (!this.destroyed) targetImg.src = assetUrl(this.assetRoot, file);
            }).catch(() => {});
          }
        }, { rootMargin: '240px' });
        this.cgObserver.observe(btn);
      }
      if (!this.boundElements.has(media)) {
        this.boundElements.add(media);
        this.listen(media, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.role-image') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const item = ch?.cg?.[Number(btn.dataset.cgIndex)];
          if (!item) return;
          this.resolveCgItem(item)
            .then(file => this.openImageModal(`${ch.name} · ${item.label || item.tag}`, file))
            .catch(err => console.warn('[kyonyuburstx] cg resolve failed', item.tag, err?.message || err));
        }, true);
      }
    }

    // Voices: resolve voice tag to local m4a before playing in role page player.
    const voicesEl = $('role-voices');
    if (voicesEl) {
      const voices = character.voices || [];
      const choiceBtns = Array.from(voicesEl.querySelectorAll<HTMLElement>('.voice-choice'));
      for (let i = 0; i < choiceBtns.length; i++) {
        const item = voices[i];
        if (item) choiceBtns[i].dataset.voiceTag = item.tag;
      }
      if (!this.boundElements.has(voicesEl)) {
        this.boundElements.add(voicesEl);
        this.listen(voicesEl, 'click', e => {
          if (this.destroyed) return;
          const btn = (e.target as HTMLElement)?.closest('.voice-choice') as HTMLButtonElement | null;
          if (!btn) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          const ch = this.activeCharacter;
          const tag = btn.dataset.voiceTag || ch?.voices?.[0]?.tag;
          if (!tag) return;
          const voiceTitle = $('role-voice-title');
          const audition = $('role-voice-player') as HTMLAudioElement | null;
          for (const b of Array.from(voicesEl.querySelectorAll('.voice-choice'))) {
            b.classList.toggle('is-playing', b === btn);
            b.setAttribute('aria-pressed', String(b === btn));
          }
          btn.classList.add('is-loading');
          this.resolveMedia('voice', tag).then(res => {
            btn.classList.remove('is-loading');
            if (this.destroyed || !audition) return;
            if (voiceTitle) {
              voiceTitle.textContent = btn.textContent || '角色语音';
              voiceTitle.hidden = false;
            }
            audition.src = assetUrl(this.assetRoot, res.file);
            audition.hidden = false;
            audition.play().catch(() => {});
          }).catch(err => {
            btn.classList.remove('is-loading');
            if (voiceTitle) voiceTitle.textContent = `语音拉取失败：${err?.message || err}`;
          });
        }, true);
      }
    }
  }
}
