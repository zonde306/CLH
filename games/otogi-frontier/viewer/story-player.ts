import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Player } from './spine-player.ts';
import { readScene } from './reader-scene.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag); item.className = className; item.textContent = text; return item;
};
const cleanText = (text: unknown) => String(text || '').replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/?(?:color|size|b|i|ruby|rt|font)(?:=[^>]*)?>/gi, '').replace(/\\n/g, '\n');
const POSITION_X: Record<number, number> = { 1: 200, 2: 420, 3: 640, 4: 860, 5: 1080 };
const DEFAULT_SETTINGS = { bgm: 55, se: 60, voice: 80, autovoice: true };
type Settings = typeof DEFAULT_SETTINGS;

export class OtogiStoryPlayer {
  host: HTMLElement; options: any; asset: (file: string) => string; onError: (error: Error) => void;
  events = new AbortController();
  stage = node('div', 'otogi-stage');
  background = node('img', 'otogi-background'); actors = node('div', 'otogi-actors');
  motion = node('div', 'otogi-motion'); fade = node('div', 'otogi-fade');
  notice = node('div', 'otogi-notice', '部分演出素材尚未保存，可通过“下载剧情”补齐。');
  dialogue = node('div', 'otogi-dialogue'); speaker = node('strong', 'otogi-speaker'); text = node('p', 'otogi-text');
  tools = node('div', 'otogi-tools'); endNote = node('div', 'otogi-end', '本章结束');
  overlay: HTMLElement | null = null;
  toolbar: StoryControls; status = node('span', 'otogi-position', '正在读取剧情…');
  data: any = null; lineIndices: number[] = []; linePosition = 0; finished = false;
  typingTimer: ReturnType<typeof setInterval> | null = null; typingDone = true; fullText = '';
  auto = false; skip = false; hiddenDialogue = false; settings: Settings = { ...DEFAULT_SETTINGS };
  bgm: HTMLAudioElement | null = null; voice: HTMLAudioElement | null = null; voiceActive = false;
  sounds = new Set<HTMLAudioElement>(); autoTimer: ReturnType<typeof setTimeout> | null = null;
  spine: Player | null = null; spineFile: string | null = null; renderGeneration = 0; destroyed = false;
  lastSoundToken: number | null = null; lastTransitionToken: number | null = null;
  actorSignature = ''; backgroundFile: string | null = null;
  autoButton: HTMLButtonElement; skipButton: HTMLButtonElement; hideButton: HTMLButtonElement;

  constructor(public container: HTMLElement, options: any) {
    this.host = container; this.options = options; this.onError = options.onError || (() => {});
    this.asset = file => options.asset(file);
    this.host.classList.add('otogi-reader'); this.host.tabIndex = 0;
    this.host.setAttribute('aria-label', '童话边境剧情画面，点击或按空格继续');
    this.loadSettings();
    this.background.alt = ''; this.background.hidden = true; this.background.draggable = false;
    this.motion.hidden = true; this.notice.hidden = true; this.endNote.hidden = true;
    this.speaker.hidden = true; this.text.setAttribute('aria-live', 'polite'); this.text.textContent = '';
    this.dialogue.append(this.speaker, this.text);
    const tool = (label: string, title: string, action: () => void) => {
      const button = node('button', 'otogi-tool', label) as HTMLButtonElement;
      button.type = 'button'; button.title = title; button.setAttribute('aria-label', title);
      button.addEventListener('click', event => { event.stopPropagation(); action(); }, { signal: this.events.signal });
      this.tools.append(button); return button;
    };
    this.autoButton = tool('自动', '自动播放', () => this.setAuto(!this.auto));
    this.skipButton = tool('快进', '快进剧情', () => this.setSkip(!this.skip));
    tool('记录', '历史记录', () => this.openHistory());
    tool('设置', '播放设置', () => this.openSettings());
    this.hideButton = tool('隐藏', '隐藏对白（H）', () => this.toggleDialogue());
    this.autoButton.setAttribute('aria-pressed', 'false'); this.skipButton.setAttribute('aria-pressed', 'false'); this.hideButton.setAttribute('aria-pressed', 'false');
    this.stage.append(this.background, this.actors, this.motion, this.fade, this.notice, this.dialogue, this.tools, this.endNote);
    this.toolbar = new StoryControls(this.host, { previous: () => this.previous(), next: () => this.next(), restart: () => this.restart() },
      { className: 'otogi-controls', position: this.status, onError: error => this.fail(error) });
    this.host.replaceChildren(this.stage, this.toolbar.element);
    this.host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,input,select,textarea,a,.otogi-overlay')) return;
      this.next();
    }, { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { this.bgm?.pause(); this.voice?.pause(); for (const audio of this.sounds) audio.pause(); }
      else if (this.bgm?.paused && !this.destroyed) this.bgm.play().catch(() => {});
    }, { signal: this.events.signal });
  }

  loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem('otogi-reader-settings-v1') || '{}');
      for (const key of ['bgm', 'se', 'voice'] as const) if (Number.isFinite(saved[key])) this.settings[key] = Math.max(0, Math.min(100, Number(saved[key])));
      if (typeof saved.autovoice === 'boolean') this.settings.autovoice = saved.autovoice;
    } catch (error) { console.debug('童话边境播放设置读取失败', error); }
  }
  applyVolumes() {
    if (this.bgm) this.bgm.volume = this.settings.bgm / 100;
    if (this.voice) this.voice.volume = this.settings.voice / 100;
  }
  onKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && this.overlay) { event.preventDefault(); event.stopPropagation(); this.closeOverlay(); return; }
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.next(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.previous(); }
    else if (event.key.toLowerCase() === 'h') this.toggleDialogue();
  }
  setStatus() {
    this.toolbar.previous.disabled = !this.data || this.linePosition <= 0 && !this.finished;
    this.toolbar.next.disabled = !this.data || this.finished;
    this.toolbar.restart.disabled = !this.data;
    this.status.textContent = !this.data ? '正在读取剧情…' : this.finished ? '本章结束' : `第 ${this.linePosition + 1} / ${this.lineIndices.length} 句`;
    this.endNote.hidden = !this.finished;
  }
  save() {
    if (!this.data) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ revision: this.data.id || this.data.scene, line: this.linePosition, finished: this.finished })); } catch (error) { console.debug('童话边境进度保存失败', error); }
  }
  fillResources(data: any) {
    const resources = { ...(data.resources || {}) }, library = this.options.library || {};
    for (const dep of data.dependencies || []) {
      const ref = dep.kind + ':' + dep.name; if (resources[ref]) continue;
      const list = ['voices', 'music', 'sound'].includes(dep.kind) ? library.audio || [] : library.images || [];
      const found = list.find((item: any) => item.resource === dep.name && (dep.kind === 'actors' || !item.character || item.character === data.character));
      if (found?.file) resources[ref] = found.file;
    }
    if (!resources['cg:' + data.scene]) {
      const model = (library.skeletons || []).find((item: any) => item.character === data.character && item.scene === data.scene);
      if (model?.file) resources['cg:' + data.scene] = model.file;
    }
    data.resources = resources;
    const clips = (library.audio || []).filter((item: any) => item.character === data.character && item.scene === data.scene);
    const prefix = data.character && data.scene ? 'c_' + String(data.character).slice(0, -1) + '_' + String(data.scene).at(-1) + '_' : '';
    data.voices = { ...(data.voices || {}) };
    for (const row of data.commands || []) {
      if (row.command !== 'mess' || !row.args?.[2]) continue;
      const ref = String(row.args[2]); if (data.voices[ref]) continue;
      const clip = ref.startsWith('adventure:')
        ? clips.find((item: any) => item.resource === 'voice_adventure_' + data.scene && String(item.name || '').startsWith(prefix + ref.split(':')[1].padStart(3, '0') + '_'))
        : ref.startsWith('intro:')
          ? clips.find((item: any) => item.resource === 'voice_adventure_' + data.scene && item.name === ref.slice(6))
          : clips.find((item: any) => item.resource === 'voice_still_' + data.scene && item.name === ref);
      if (clip?.file) data.voices[ref] = clip.file;
    }
  }
  async load(data: any) {
    if (!data || !Array.isArray(data.commands)) throw new Error('童话边境剧情文件无效。');
    this.data = data; this.fillResources(data);
    this.lineIndices = data.commands.map((row: any, index: number) => row.command === 'mess' ? index : -1).filter((index: number) => index >= 0);
    if (!this.lineIndices.length) throw new Error('剧情中没有可播放的对白。');
    this.finished = false; this.linePosition = 0; this.auto = false; this.skip = false; this.hiddenDialogue = false;
    this.autoButton.setAttribute('aria-pressed', 'false'); this.skipButton.setAttribute('aria-pressed', 'false'); this.hideButton.setAttribute('aria-pressed', 'false');
    this.dialogue.hidden = false; this.notice.hidden = true; this.endNote.hidden = true;
    this.stopAllAudio(); this.clearAuto(); this.clearTyping(); this.closeOverlay();
    this.resetStage();
    let saved: any = null;
    try { saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null'); } catch (error) { console.debug('童话边境进度读取失败', error); }
    if (saved && saved.revision === (data.id || data.scene) && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.lineIndices.length) {
      this.linePosition = saved.line; this.finished = !!saved.finished;
    }
    this.renderLine({ effects: false, initial: true });
    this.host.focus({ preventScroll: true });
  }
  resetStage() {
    this.spine?.destroy(); this.spine = null; this.spineFile = null; this.motion.replaceChildren(); this.motion.hidden = true;
    this.background.hidden = true; this.background.removeAttribute('src'); this.backgroundFile = null;
    this.actors.replaceChildren(); this.actorSignature = ''; this.fade.classList.remove('play');
    this.lastSoundToken = null; this.lastTransitionToken = null;
  }
  fail(error: Error) {
    this.destroy(); this.onError?.(error);
    const message = node('p', 'otogi-error', error.message || String(error)); message.setAttribute('role', 'alert');
    this.container.replaceChildren(message);
  }
  destroy() {
    if (this.destroyed) return; this.destroyed = true; this.renderGeneration++;
    this.events.abort(); this.clearTyping(); this.clearAuto(); this.closeOverlay();
    this.stopAllAudio(); this.spine?.destroy(); this.spine = null; this.toolbar?.destroy();
    this.container.replaceChildren();
  }

  renderLine({ effects = false, initial = false }: { effects?: boolean; initial?: boolean } = {}) {
    if (!this.data || this.destroyed) return;
    const generation = ++this.renderGeneration;
    this.clearTyping(); this.clearAuto(); this.stopVoice();
    const commandIndex = this.lineIndices[this.linePosition];
    const scene = readScene(this.data, commandIndex, this.options.library?.skeletons || [], this.options.library?.images || []) as any;
    this.applyScene(scene, { effects, initial, generation, commandIndex });
    const line = this.data.commands[commandIndex] || {};
    const speaker = String(line.args?.[0] || '').trim();
    const text = cleanText(line.args?.[1]).replace(/%user_name/g, this.options.characterName || '你');
    this.speaker.textContent = speaker; this.speaker.hidden = !speaker;
    this.fullText = text; this.text.textContent = ''; this.typingDone = false;
    if (effects) this.save();
    this.setStatus();
    const instant = initial || this.skip;
    if (!initial && !this.skip) this.startVoice(line.args?.[2]);
    if (instant) { this.reveal(); return; }
    let length = 1; this.text.textContent = text.slice(0, length);
    this.typingTimer = setInterval(() => {
      length++; this.text.textContent = text.slice(0, length);
      if (length >= text.length) this.finishTyping();
    }, 22);
  }
  finishTyping() {
    this.clearTyping(); this.text.textContent = this.fullText; this.typingDone = true; this.scheduleAuto();
  }
  reveal() { if (this.typingDone) return; this.finishTyping(); }
  clearTyping() { if (this.typingTimer) { clearInterval(this.typingTimer); this.typingTimer = null; } }
  clearAuto() { if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; } }
  next() {
    if (!this.data || this.finished || this.destroyed) return;
    if (!this.typingDone) { this.reveal(); return; }
    this.clearAuto(); this.stopVoice();
    if (this.linePosition < this.lineIndices.length - 1) { this.linePosition++; this.renderLine({ effects: true }); return; }
    this.finished = true; this.save(); this.setStatus();
  }
  previous() {
    if (!this.data || this.destroyed) return;
    this.clearAuto(); this.stopVoice();
    if (this.linePosition > 0) this.linePosition--;
    this.finished = false; this.renderLine({ effects: false });
  }
  restart() {
    if (!this.data || this.destroyed) return;
    this.clearAuto(); this.clearTyping(); this.stopVoice(); this.resetStage();
    this.auto = false; this.skip = false; this.autoButton.setAttribute('aria-pressed', 'false'); this.skipButton.setAttribute('aria-pressed', 'false');
    this.linePosition = 0; this.finished = false; this.renderLine({ effects: false });
  }
  setAuto(value: boolean) {
    this.auto = value; this.autoButton.setAttribute('aria-pressed', String(value)); this.scheduleAuto();
  }
  setSkip(value: boolean) {
    this.skip = value; this.skipButton.setAttribute('aria-pressed', String(value));
    if (value) { if (!this.typingDone) this.reveal(); else this.scheduleAuto(); }
    else this.clearAuto();
  }
  scheduleAuto() {
    this.clearAuto();
    if ((!this.auto && !this.skip) || this.finished || !this.data || !this.typingDone || (!this.skip && this.voiceActive)) return;
    const delay = this.skip ? 110 : Math.min(8000, 1100 + this.fullText.length * 35);
    this.autoTimer = setTimeout(() => { if (!this.destroyed && !this.finished) this.next(); }, delay);
  }
  toggleDialogue() {
    this.hiddenDialogue = !this.hiddenDialogue; this.dialogue.hidden = this.hiddenDialogue;
    this.hideButton.setAttribute('aria-pressed', String(this.hiddenDialogue));
  }
  startVoice(reference: string) {
    this.stopVoice();
    if (!reference || !this.settings.autovoice) return;
    const file = this.data.voices?.[reference];
    if (!file) return;
    const audio = new Audio(this.asset(file)); audio.volume = this.settings.voice / 100;
    const settled = () => { if (this.voice === audio) { this.voiceActive = false; this.scheduleAuto(); } };
    audio.addEventListener('ended', settled); audio.addEventListener('error', settled);
    this.voice = audio; this.voiceActive = true;
    audio.play().catch(() => settled());
  }
  stopVoice() {
    this.voiceActive = false;
    if (!this.voice) return; const audio = this.voice; this.voice = null;
    audio.pause(); audio.removeAttribute('src'); audio.load();
  }
  stopAllAudio() { this.stopVoice(); if (this.bgm) { this.bgm.pause(); this.bgm.removeAttribute('src'); this.bgm.load(); this.bgm = null; } for (const audio of this.sounds) { audio.pause(); audio.removeAttribute('src'); audio.load(); } this.sounds.clear(); }
  playSound(file: string) {
    const audio = new Audio(this.asset(file)); audio.volume = this.settings.se / 100; this.sounds.add(audio);
    const done = () => { this.sounds.delete(audio); audio.removeAttribute('src'); };
    audio.addEventListener('ended', done); audio.addEventListener('error', done);
    audio.play().catch(done);
  }
  markMissing() { this.notice.hidden = false; }
  applyMusic(file: string | null) {
    if (!file) { if (this.bgm) { this.bgm.pause(); this.bgm.removeAttribute('src'); this.bgm.load(); this.bgm = null; } return; }
    if (this.bgm?.dataset.file === file) { if (this.bgm.paused) this.bgm.play().catch(() => {}); return; }
    if (this.bgm) { this.bgm.pause(); this.bgm.removeAttribute('src'); this.bgm.load(); }
    const audio = new Audio(this.asset(file)); audio.loop = true; audio.volume = this.settings.bgm / 100; audio.dataset.file = file;
    this.bgm = audio; audio.play().catch(() => {});
  }
  applyScene(scene: any, { effects, generation, commandIndex }: any) {
    let missing = false;
    const list = !scene.model && Array.isArray(scene.actors) ? scene.actors : [];
    if (list.some((actor: any) => !actor.file)) missing = true;
    if (!scene.model && !scene.image) {
      let imageRef = null, spineRef = null;
      for (let i = 0; i <= commandIndex; i++) {
        const row = this.data.commands[i];
        if (row.command === 'image' || row.command === 'spine_image') imageRef = row.args[0];
        if (row.command === 'spine') spineRef = row.args[0];
        if (['image_delete', 'spine_image_delete'].includes(row.command) && imageRef === row.args[0]) imageRef = null;
      }
      if (imageRef || spineRef) missing = true;
    }
    if (scene.model) {
      this.background.hidden = true; this.backgroundFile = null;
      this.actors.replaceChildren(); this.actorSignature = ''; this.motion.hidden = false;
      void this.applyMotion(scene, generation);
    } else {
      if (this.spine) { this.spine.destroy(); this.spine = null; this.spineFile = null; }
      this.motion.hidden = true; this.motion.replaceChildren();
      if (scene.image) {
        if (this.backgroundFile !== scene.image) {
          this.backgroundFile = scene.image; this.background.src = this.asset(scene.image); this.background.hidden = false;
        }
      } else { this.background.hidden = true; this.backgroundFile = null; }
      const signature = JSON.stringify(list.map((actor: any) => [actor.id, actor.position, actor.facial, actor.talking, actor.fadeIn, actor.reference, actor.file]));
      if (signature !== this.actorSignature) {
        this.actorSignature = signature; this.actors.replaceChildren();
        for (const actor of list) {
          if (!actor.file) continue;
          const item = node('div', 'otogi-actor'); if (actor.talking) item.classList.add('talking'); if (actor.fadeIn) item.classList.add('fade-in');
          const x = POSITION_X[Number(actor.position)] ?? POSITION_X[3]; item.style.left = (x / 1280 * 100) + '%';
          const img = node('img'); img.src = this.asset(actor.file); img.alt = ''; img.draggable = false;
          img.addEventListener('error', () => { if (!this.destroyed) this.markMissing(); });
          item.append(img); this.actors.append(item);
        }
      }
    }
    this.applyMusic(scene.music || null);
    const soundToken = scene.sound?.token ?? null, transitionToken = scene.transition?.token ?? null;
    if (effects && soundToken !== null && soundToken !== this.lastSoundToken) {
      if (scene.sound?.file) this.playSound(scene.sound.file); else missing = true;
    }
    this.lastSoundToken = soundToken;
    if (effects && transitionToken !== null && transitionToken !== this.lastTransitionToken) {
      this.fade.classList.remove('play'); void this.fade.offsetWidth; this.fade.classList.add('play');
    }
    this.lastTransitionToken = transitionToken;
    if (missing) this.markMissing();
  }
  async applyMotion(scene: any, generation: number) {
    const model = scene.model; if (!model) return;
    if (this.spine && this.spineFile === model.file) { this.spine.setAnimation(scene.animation, scene.loop, scene.token); return; }
    this.spine?.destroy(); this.spine = null; this.spineFile = null; this.motion.replaceChildren();
    const player = new Player(this.motion); this.spine = player; this.spineFile = model.file;
    try {
      await player.load(model, { assetRoot: this.options.assetRoot, animation: scene.animation, loop: scene.loop, token: scene.token, placement: scene.placement });
      if (this.destroyed || generation !== this.renderGeneration || this.spine !== player) { player.destroy(); return; }
    } catch {
      if (this.spine === player) { player.destroy(); this.spine = null; this.spineFile = null; this.motion.replaceChildren(); this.markMissing(); }
    }
  }
  openOverlay(panel: HTMLElement) {
    this.closeOverlay(); this.overlay = panel; this.stage.append(panel);
  }
  closeOverlay() { if (this.overlay) { this.overlay.remove(); this.overlay = null; } }
  modal(title: string, className = '') {
    const panel = node('div', 'otogi-overlay'); panel.addEventListener('click', event => { if (event.target === panel) this.closeOverlay(); });
    const box = node('section', 'otogi-modal ' + className); box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', title);
    box.addEventListener('click', event => event.stopPropagation());
    box.append(node('h2', 'otogi-modal-title', title)); panel.append(box);
    return { panel, box };
  }
  modalButton(label: string, action: () => void, primary = false) {
    const button = node('button', 'otogi-modal-button' + (primary ? ' primary' : ''), label) as HTMLButtonElement;
    button.type = 'button'; button.addEventListener('click', action); return button;
  }
  openHistory() {
    const { panel, box } = this.modal('历史记录', 'otogi-history');
    const list = node('div', 'otogi-history-list');
    for (let index = 0; index <= this.linePosition; index++) {
      const line = this.data.commands[this.lineIndices[index]] || {};
      const row = node('button', 'otogi-history-row') as HTMLButtonElement; row.type = 'button';
      if (index === this.linePosition) row.setAttribute('aria-current', 'true');
      const speaker = String(line.args?.[0] || ''); if (speaker) row.append(node('strong', '', speaker));
      row.append(node('span', '', cleanText(line.args?.[1]).replace(/%user_name/g, this.options.characterName || '你')));
      row.addEventListener('click', () => { this.closeOverlay(); this.linePosition = index; this.finished = false; this.clearAuto(); this.renderLine({ effects: false }); });
      list.append(row);
    }
    const footer = node('div', 'otogi-modal-footer'); footer.append(this.modalButton('关闭', () => this.closeOverlay()));
    box.append(list, footer); this.openOverlay(panel); list.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
  }
  openSettings() {
    const { panel, box } = this.modal('播放设置');
    const controls: any[] = [];
    for (const [key, label] of [['bgm', '背景音乐'], ['se', '音效'], ['voice', '语音']] as const) {
      const row = node('label', 'otogi-setting-row'), title = node('span', '', label), input = node('input') as HTMLInputElement, output = node('output', '', String(this.settings[key]));
      input.type = 'range'; input.min = '0'; input.max = '100'; input.value = String(this.settings[key]); input.setAttribute('aria-label', label);
      input.addEventListener('input', () => { this.settings[key] = Number(input.value); output.value = input.value; this.applyVolumes(); });
      row.append(title, input, output); box.append(row); controls.push({ key, input, output });
    }
    const checkRow = node('label', 'otogi-setting-check'), check = node('input') as HTMLInputElement, checkText = node('span', '', '自动播放剧情语音');
    check.type = 'checkbox'; check.checked = this.settings.autovoice;
    check.addEventListener('change', () => { this.settings.autovoice = check.checked; if (!check.checked) this.stopVoice(); });
    checkRow.append(check, checkText); box.append(checkRow); controls.push({ key: 'autovoice', input: check });
    const footer = node('div', 'otogi-modal-footer');
    const reset = this.modalButton('恢复默认', () => {
      this.settings = { ...DEFAULT_SETTINGS }; this.applyVolumes();
      for (const item of controls) { if (item.key === 'autovoice') item.input.checked = this.settings.autovoice; else { item.input.value = String(this.settings[item.key]); item.output.value = item.input.value; } }
    });
    const save = this.modalButton('保存设置', () => { this.saveSettings(); this.closeOverlay(); }, true);
    footer.append(reset, save); box.append(footer); this.openOverlay(panel);
  }
  saveSettings() { try { localStorage.setItem('otogi-reader-settings-v1', JSON.stringify(this.settings)); } catch (error) { console.debug('童话边境播放设置保存失败', error); } }
}
