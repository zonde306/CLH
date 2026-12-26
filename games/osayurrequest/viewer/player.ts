import * as PIXI from 'pixi.js';
import { SpineStage, loadSpine, releaseSpine, resolveMedia, type SpineEntry } from './spine-common.ts';

export interface MotionModel {
  id?: string;
  file?: string;
  label?: string;
  kind?: string;
  modelKind?: string;
  spineKey?: string;
  videoKey?: string;
  animations?: string[];
  skins?: string[];
  defaultAnimation?: string;
  defaultSkin?: string;
  interactive?: { zones?: Record<string, string[]> };
  voicePools?: Record<string, string[]>;
  desc?: string;
  dialogue?: string;
}

type ZoneKey = 'idle' | 'head' | 'chest' | 'lower' | 'other';

const ZONE_LABELS: Record<ZoneKey, string> = {
  idle: '待机切换',
  head: '摸头',
  chest: '胸部',
  lower: '下身',
  other: '其它互动',
};
const ZONE_ORDER: ZoneKey[] = ['idle', 'head', 'chest', 'lower', 'other'];

export class Player {
  container: HTMLElement;
  stage: SpineStage | null = null;
  video: HTMLVideoElement | null = null;
  toolbar: HTMLDivElement | null = null;
  captionEl: HTMLDivElement | null = null;
  statusEl: HTMLDivElement | null = null;
  model: MotionModel | null = null;
  assetRoot = '/games/osayurrequest/library/';
  entry: SpineEntry | null = null;
  private destroyed = false;
  private loadGen = 0;
  private zoneIndex: Record<ZoneKey, number> = { idle: 0, head: 0, chest: 0, lower: 0, other: 0 };
  private currentZone: ZoneKey = 'idle';
  private idleLayers: string[] = [];
  private lastVoice = '';
  private audio: HTMLAudioElement | null = null;
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private reactionGen = 0;
  private currentSkin = '';

  constructor(container: HTMLElement) {
    this.container = container;
    this.container.classList.add('osayu-player');
  }

  private setStatus(text: string, visible = true) {
    if (!this.statusEl) {
      this.statusEl = document.createElement('div');
      this.statusEl.className = 'osayu-player-status';
      this.container.appendChild(this.statusEl);
    }
    this.statusEl.textContent = text;
    this.statusEl.hidden = !visible;
  }

  async load(model: MotionModel, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const gen = ++this.loadGen;
    this.clearContent();
    this.model = model;
    if (options.assetRoot) this.assetRoot = options.assetRoot;
    if (model.kind === 'video' || model.videoKey) {
      await this.loadVideo(model, gen);
      return;
    }
    const spineKey = model.spineKey || (model.id && model.id.startsWith('portrait:') ? model.id.slice(9) : '');
    if (!spineKey) throw new Error('模型缺少 Spine 资源标识。');
    this.setStatus('正在加载 Spine 立绘…');
    const entry = await loadSpine(this.assetRoot, spineKey);
    if (this.destroyed || gen !== this.loadGen) { releaseSpine(entry); return; }
    this.entry = entry;
    this.stage = new SpineStage(this.container);
    this.stage.onComplete = track => {
      if (track === 0 && this.currentZone !== 'idle' && model.modelKind === 'aichat') {
        this.returnToIdle();
      }
    };
    const isAIChat = model.modelKind === 'aichat' || Boolean(model.interactive?.zones);
    const skins = entry.skins.filter(s => s && s !== 'default');
    let defaultSkin = model.defaultSkin || '';
    if (!defaultSkin && skins.length && !isAIChat) defaultSkin = skins[0];
    this.currentSkin = defaultSkin;
    this.idleLayers = ['idle'];
    if (isAIChat) {
      this.setupInteractive(model, options.animation);
    } else {
      const anim = options.animation || model.defaultAnimation || entry.defaultAnimation || entry.animations[0] || 'idle';
      const loop = !/click|attack|skill/i.test(anim);
      this.stage.setModel(entry, { anims: [anim], loop, skin: defaultSkin || undefined, fit: { mode: model.modelKind === 'cg' ? 'cg' : 'portrait' } });
      this.buildNonInteractiveToolbar(entry, skins, defaultSkin, model.modelKind === 'cg');
    }
    this.setStatus('', false);
  }

  private async loadVideo(model: MotionModel, gen: number) {
    this.setStatus('正在加载动态 CG 视频…');
    const key = model.videoKey || '';
    const res = await resolveMedia(this.assetRoot, 'video', key);
    if (this.destroyed || gen !== this.loadGen) return;
    const video = document.createElement('video');
    video.className = 'osayu-motion-video';
    video.controls = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    video.muted = false;
    video.src = res.absUrl;
    video.dataset.videoKey = key;
    this.container.appendChild(video);
    this.video = video;
    video.addEventListener('loadeddata', () => {
      if (this.video !== video) return;
      this.setStatus('', false);
      video.play().catch(() => {
        video.muted = true;
        video.play().catch(() => {});
      });
    });
    video.addEventListener('error', () => {
      this.setStatus('视频加载失败，请重试或更新资源。');
    });
    if (model.desc || model.label) {
      this.captionEl = document.createElement('div');
      this.captionEl.className = 'osayu-caption';
      this.captionEl.textContent = model.desc || model.label || '';
      this.container.appendChild(this.captionEl);
    }
  }

  private setupInteractive(model: MotionModel, animation?: string) {
    if (!this.stage || !this.entry) return;
    const zones = model.interactive?.zones || {};
    const pickIdleVariant = () => {
      const list = zones.idle || [];
      if (!list.length) return ['idle'];
      const raw = list[this.zoneIndex.idle % list.length] || '';
      return raw.split('+').filter(Boolean);
    };
    this.idleLayers = pickIdleVariant();
    this.stage.setModel(this.entry, {
      anims: this.idleLayers,
      loop: true,
      fit: { mode: 'portrait' },
    });
    this.bindStageClick();
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'osayu-zone-toolbar';
    for (const z of ZONE_ORDER) {
      if (z !== 'idle' && !zones[z]?.length) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'osayu-zone-btn';
      btn.textContent = ZONE_LABELS[z];
      btn.dataset.zone = z;
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        this.playZone(z);
      });
      this.toolbar.appendChild(btn);
    }
    this.container.appendChild(this.toolbar);
    this.captionEl = document.createElement('div');
    this.captionEl.className = 'osayu-ai-caption';
    this.captionEl.textContent = [model.desc, model.dialogue].filter(Boolean).join(' — ') || '点击画面中的角色身体部位或使用上方按钮互动';
    this.container.appendChild(this.captionEl);
    this.setInteractiveHighlight('idle');
    if (animation && ZONE_ORDER.includes(animation as ZoneKey) && animation !== 'idle') {
      this.playZone(animation as ZoneKey);
    }
  }

  private setInteractiveHighlight(zone: ZoneKey) {
    this.container.querySelectorAll('.osayu-zone-btn').forEach(el => {
      el.classList.toggle('active', (el as HTMLElement).dataset.zone === zone);
    });
  }

  playZone(zone: ZoneKey) {
    if (!this.model || !this.stage || this.destroyed) return;
    const zones = this.model.interactive?.zones || {};
    const list = zones[zone] || [];
    this.currentZone = zone;
    this.setInteractiveHighlight(zone);
    if (zone === 'idle') {
      const raw = list.length ? list[this.zoneIndex.idle % list.length] : '';
      this.zoneIndex.idle++;
      const parts = raw ? raw.split('+').filter(Boolean) : ['idle'];
      this.idleLayers = parts.length ? parts : ['idle'];
      if (this.restoreTimer) { clearTimeout(this.restoreTimer); this.restoreTimer = null; }
      this.stage.setLoop(true);
      this.stage.playLayers(this.idleLayers, true);
      return;
    }
    if (!list.length) return;
    const raw = list[this.zoneIndex[zone] % list.length] || '';
    this.zoneIndex[zone]++;
    const parts = raw.split('+').filter(Boolean);
    const play = parts.length ? parts : ['idle'];
    this.stage.playLayers(play, false);
    this.playTouchVoice(zone);
    // Fallback return to idle if animation lacks complete event (e.g. partial track set).
    const gen = ++this.reactionGen;
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = setTimeout(() => {
      if (!this.destroyed && gen === this.loadGen && this.currentZone === zone) this.returnToIdle();
    }, 4200);
  }

  private returnToIdle() {
    if (!this.stage) return;
    this.currentZone = 'idle';
    this.setInteractiveHighlight('idle');
    this.stage.playLayers(this.idleLayers.length ? this.idleLayers : ['idle'], true);
  }

  private playTouchVoice(zone: ZoneKey) {
    const pools = this.model?.voicePools || {};
    const mapPool: Record<ZoneKey, string[]> = {
      head: pools.head?.length ? pools.head : (pools.touch || []),
      chest: pools.chest?.length ? pools.chest : (pools.touch || []),
      lower: pools.lower?.length ? pools.lower : (pools.other || []),
      other: pools.other?.length ? pools.other : (pools.touch || []),
      idle: [],
    };
    const candidates = (mapPool[zone] || []).filter(v => v && v !== this.lastVoice);
    if (!candidates.length) return;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    this.lastVoice = chosen;
    void resolveMedia(this.assetRoot, 'voice', chosen).then(res => {
      if (this.destroyed) return;
      if (!this.audio) this.audio = new Audio();
      this.audio.pause();
      this.audio.src = res.absUrl;
      this.audio.play().catch(() => {});
    }).catch(() => {});
  }

  private bindStageClick() {
    if (!this.stage) return;
    const view = this.stage.app.view as HTMLCanvasElement;
    view.style.cursor = 'pointer';
    view.addEventListener('pointerdown', ev => {
      if (this.currentZone !== 'idle' && this.model?.modelKind === 'aichat') return;
      const rect = view.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      this.playZone(this.hitZoneAt(x, y));
    });
  }

  private hitZoneAt(x: number, y: number): ZoneKey {
    const sp = this.stage?.sp;
    if (sp) {
      const candidates: Array<[string, ZoneKey]> = [
        ['click_head', 'head'],
        ['click_oppai', 'chest'],
        ['click_lower', 'lower'],
        ['click_leg', 'lower'],
        ['click_arm', 'other'],
      ];
      let best: ZoneKey | null = null;
      let bestDist = Infinity;
      const pt = new PIXI.Point();
      const W = this.stage?.app.screen.width || 600;
      const H = this.stage?.app.screen.height || 600;
      const radius = Math.min(W, H) * 0.16;
      for (const [boneName, zone] of candidates) {
        const bone = sp.skeleton.findBone(boneName);
        if (!bone) continue;
        const gp = sp.toGlobal(pt.set(bone.worldX, bone.worldY));
        const d = Math.hypot(gp.x - x, gp.y - y);
        if (d < bestDist) { bestDist = d; best = zone; }
      }
      if (best && bestDist <= radius) return best;
    }
    const h = this.container.clientHeight || 600;
    const r = y / h;
    if (r < 0.3) return 'head';
    if (r < 0.6) return 'chest';
    if (r < 0.86) return 'lower';
    return 'other';
  }

  private buildNonInteractiveToolbar(entry: SpineEntry, skins: string[], defaultSkin: string, isCg: boolean) {
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'osayu-zone-toolbar osayu-spine-toolbar';
    if (skins.length > 1) {
      const label = document.createElement('label');
      label.textContent = '表情/皮肤 ';
      const sel = document.createElement('select');
      sel.className = 'osayu-skin-select';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = '默认';
      sel.appendChild(defOpt);
      for (const s of skins) {
        const o = document.createElement('option');
        o.value = s;
        o.textContent = s;
        sel.appendChild(o);
      }
      sel.value = defaultSkin && skins.includes(defaultSkin) ? defaultSkin : '';
      sel.addEventListener('change', () => {
        this.currentSkin = sel.value;
        if (this.currentSkin) this.stage?.setSkin(this.currentSkin);
        else this.stage?.setSkin(entry.defaultSkin);
      });
      label.appendChild(sel);
      this.toolbar.appendChild(label);
    }
    const note = document.createElement('span');
    note.className = 'osayu-toolbar-note';
    note.textContent = `${entry.animations.length} 个骨骼动作${isCg ? ' · 表情下拉切换皮肤' : ''}`;
    this.toolbar.appendChild(note);
    this.container.appendChild(this.toolbar);
  }

  setAnimation(name: string) {
    if (!name) return;
    const isAIChat = Boolean(this.model?.interactive?.zones);
    if (isAIChat && (ZONE_ORDER as string[]).includes(name)) {
      this.playZone(name as ZoneKey);
      return;
    }
    if (!this.stage || !this.entry) return;
    if (name.includes('+')) {
      const parts = name.split('+').filter(Boolean);
      this.stage.playLayers(parts, true);
      return;
    }
    if (this.entry.animations.includes(name)) {
      this.stage.playLayers([name], true);
    }
  }

  private clearContent() {
    if (this.restoreTimer) { clearTimeout(this.restoreTimer); this.restoreTimer = null; }
    if (this.audio) { this.audio.pause(); this.audio = null; }
    if (this.video) { this.video.pause(); this.video.remove(); this.video = null; }
    if (this.stage) { this.stage.destroy(); this.stage = null; }
    this.entry = null;
    if (this.toolbar) { this.toolbar.remove(); this.toolbar = null; }
    if (this.captionEl) { this.captionEl.remove(); this.captionEl = null; }
    if (this.statusEl) { this.statusEl.remove(); this.statusEl = null; }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadGen++;
    this.clearContent();
  }
}

export default Player;
