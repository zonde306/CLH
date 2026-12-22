import { StoryControls } from '../../../app/viewer/story-controls.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag); item.className = className; item.textContent = text; return item;
};
type StoryValue = string | number | boolean | null;
const copyVars = (vars: Map<string, StoryValue>) => new Map(vars);

export class IvnStoryPlayer {
  asset: (file: string) => string;
  positionKey: string;
  onError: (error: Error) => void;
  events = new AbortController();
  host: HTMLElement;
  stage = node('div', 'lily-stage');
  backdrop = node('img', 'lily-background');
  actors = node('div', 'lily-actors');
  dialogue = node('div', 'lily-dialogue');
  speaker = node('strong', 'lily-speaker');
  text = node('p', 'lily-text');
  choices = node('div', 'lily-choices');
  status = node('span', 'lily-position', '正在读取剧情…');
  toolbar: StoryControls;
  data: any = null;
  media: Record<string, { file: string; width?: number; height?: number }> = {};
  state = { script: 'main', index: 0 };
  callStack: { script: string; index: number }[] = [];
  vars = new Map<string, StoryValue>();
  history: { script: string; index: number; callStack: { script: string; index: number }[]; vars: Map<string, StoryValue> }[] = [];
  actorNodes = new Map<string, HTMLImageElement>();
  tracks = new Map<string, HTMLAudioElement>();
  sounds = new Set<HTMLAudioElement>();
  typing: ReturnType<typeof setTimeout> | null = null;
  fullText = '';
  lineNumber = 0;
  finished = false;
  generation = 0;
  destroyed = false;
  pendingChoice = false;

  constructor(host: HTMLElement, options: any) {
    this.host = host;
    this.asset = options.asset;
    this.positionKey = options.positionKey;
    this.onError = options.onError || (() => {});
    host.classList.add('lily-reader'); host.tabIndex = 0;
    host.setAttribute('aria-label', 'イヴンタイト 剧情画面，点击或按空格继续');
    this.backdrop.alt = ''; this.backdrop.hidden = true;
    this.speaker.hidden = true;
    this.dialogue.append(this.speaker, this.text, this.choices);
    this.stage.append(this.backdrop, this.actors, this.dialogue);
    this.toolbar = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.advance(),
      restart: () => this.restart()
    }, { className: 'lily-reader-footer', position: this.status, onError: this.onError });
    host.replaceChildren(this.stage, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,input,select')) return;
      this.advance();
    }, { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.stopAudio();
    }, { signal: this.events.signal });
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.advance(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.previous(); }
  }

  setStatus() {
    const ready = !!this.data && !this.finished;
    this.toolbar.previous.disabled = !ready || this.history.length < 2;
    this.toolbar.next.disabled = !ready || this.finished;
    this.toolbar.restart.disabled = !this.data;
    if (this.finished) this.status.textContent = '本章结束';
    else if (this.data) this.status.textContent = this.lineNumber ? `第 ${this.lineNumber} 句` : '剧情';
  }

  async load(data: any) {
    const generation = ++this.generation;
    if (!data || typeof data.scripts !== 'object' || typeof data.start !== 'string') throw new Error('イヴンタイト 剧情文件无效。');
    this.data = data; this.media = data.media || {};
    if (!data.scripts[data.start]) throw new Error('剧情起始脚本缺失。');
    this.vars.clear(); this.callStack = []; this.history = []; this.lineNumber = 0; this.finished = false;
    this.state = { script: data.start, index: 0 };
    this.pendingChoice = false; this.clearActors(); this.setBackground(null); this.stopAudio(); this.choices.replaceChildren();
    this.dialogue.hidden = false; this.speaker.hidden = true; this.text.textContent = '';
    let saved: any = null;
    try { saved = JSON.parse(localStorage.getItem(this.positionKey) || 'null'); } catch (error) { console.debug('イヴンタイト 进度读取失败', error); }
    if (saved && saved.revision === (data.revision || '') && typeof saved.script === 'string' && data.scripts[saved.script]
      && Number.isInteger(saved.index) && saved.index >= 0 && saved.index <= data.scripts[saved.script].length) {
      this.state = { script: saved.script, index: saved.index };
      this.callStack = Array.isArray(saved.callStack) ? saved.callStack.filter((item: any) => item && data.scripts[item.script] && Number.isInteger(item.index)) : [];
      for (const [key, value] of Array.isArray(saved.vars) ? saved.vars : []) this.vars.set(String(key), value);
      this.lineNumber = Number(saved.lineNumber) || 0;
    }
    if (this.destroyed || generation !== this.generation) return;
    this.run();
  }

  save() {
    try {
      localStorage.setItem(this.positionKey, JSON.stringify({
        revision: this.data.revision || '', script: this.state.script, index: this.state.index,
        callStack: this.callStack, vars: [...this.vars], lineNumber: this.lineNumber
      }));
    } catch (error) { console.debug('イヴンタイト 进度保存失败', error); }
  }

  snapshot() {
    return { script: this.state.script, index: this.state.index, callStack: this.callStack.map(item => ({ ...item })), vars: copyVars(this.vars) };
  }

  restore(snapshot: { script: string; index: number; callStack: { script: string; index: number }[]; vars: Map<string, StoryValue> }) {
    this.reveal(); this.stopVoice();
    this.state = { script: snapshot.script, index: snapshot.index };
    this.callStack = snapshot.callStack.map(item => ({ ...item }));
    this.vars = copyVars(snapshot.vars);
    this.pendingChoice = false; this.choices.replaceChildren();
    this.run();
  }

  labelIndex(script: string, label: string) {
    const steps = this.data?.scripts?.[script];
    if (!Array.isArray(steps)) throw new Error('剧情脚本不存在：' + script);
    const index = steps.findIndex((step: any) => step.op === 'label' && step.name === label);
    if (index < 0) throw new Error('剧情标签不存在：' + label);
    return index + 1;
  }

  target(target: { script?: string; label?: string }, push: boolean) {
    const script = target.script || this.state.script;
    if (!this.data.scripts[script]) throw new Error('剧情脚本不存在：' + script);
    const index = target.label ? this.labelIndex(script, target.label) : (target.script ? 0 : this.state.index);
    if (push) this.callStack.push({ script: this.state.script, index: this.state.index + 1 });
    this.state = { script, index };
  }

  skipIf(steps: any[], index: number) {
    let depth = 0;
    for (let i = index; i < steps.length; i++) {
      const op = steps[i].op;
      if (op === 'if') depth++;
      else if (op === 'endif') { depth--; if (depth <= 0) return i + 1; }
    }
    return steps.length;
  }

  async run() {
    if (this.destroyed || !this.data) return;
    const generation = this.generation;
    let traversed = 0;
    try {
      while (traversed++ < 100000) {
        if (this.destroyed || generation !== this.generation) return;
        const steps = this.data.scripts[this.state.script];
        if (!Array.isArray(steps)) throw new Error('剧情脚本不存在：' + this.state.script);
        if (this.state.index >= steps.length) {
          if (this.callStack.length) { this.state = this.callStack.pop()!; continue; }
          this.finish(); return;
        }
        const step = steps[this.state.index];
        if (step.condition && !this.truthy(this.evalExpr(step.condition))) { this.state.index++; continue; }
        if (step.op === 'label') { this.state.index++; continue; }
        if (step.op === 'goto') { const target = { script: step.script, label: step.label }; this.target(target, false); continue; }
        if (step.op === 'gosub') { const target = { script: step.script, label: step.label }; this.target(target, true); continue; }
        if (step.op === 'return') {
          if (this.callStack.length) { this.state = this.callStack.pop()!; continue; }
          this.finish(); return;
        }
        if (step.op === 'if') {
          if (this.evalExpr(step.expr)) this.state.index++;
          else this.state.index = this.skipIf(steps, this.state.index);
          continue;
        }
        if (step.op === 'endif') { this.state.index++; continue; }
        if (step.op === 'setvar') { this.assign(step.expr); this.state.index++; continue; }
        if (step.op === 'clearActors') { this.clearActors(); this.state.index++; continue; }
        if (step.op === 'hidePrinter') { this.dialogue.classList.add('lily-dialogue-hidden'); this.state.index++; continue; }
        if (step.op === 'resetText') { this.reveal(); this.text.textContent = ''; this.speaker.hidden = true; this.state.index++; continue; }
        if (step.op === 'bg') { this.state.index++; this.setBackground(step.asset); continue; }
        if (step.op === 'character') { this.state.index++; this.setCharacter(step); continue; }
        if (step.op === 'hideActor') { this.state.index++; this.removeActor(step.actor); continue; }
        if (step.op === 'showActor') { this.state.index++; this.setCharacter({ ...step, x: step.x ?? 50, y: step.y ?? 0 }); continue; }
        if (step.op === 'bgm') { this.state.index++; this.playBgm(step.asset, step.loop !== false); continue; }
        if (step.op === 'stopBgm') { this.state.index++; this.stopTrack('bgm'); continue; }
        if (step.op === 'sfx') { this.state.index++; this.playSfx(step.asset); continue; }
        if (step.op === 'stopSfx') { this.state.index++; for (const audio of this.sounds) { audio.pause(); audio.removeAttribute('src'); } this.sounds.clear(); continue; }
        if (step.op === 'voice') { this.state.index++; this.playVoice(step.asset); continue; }
        if (step.op === 'stopVoice') { this.state.index++; this.stopVoice(); continue; }
        if (step.op === 'choice') {
          const options = (step.options || []).filter((option: any) => !option.condition || this.truthy(this.evalExpr(option.condition)));
          if (!options.length) { this.state.index++; continue; }
          this.pendingChoice = true;
          this.showChoices({ ...step, options });
          this.setStatus(); return;
        }
        if (step.op === 'text') {
          this.state.index++;
          this.dialogue.classList.remove('lily-dialogue-hidden');
          this.history.push({ script: this.state.script, index: this.state.index - 1, callStack: this.callStack.map(item => ({ ...item })), vars: copyVars(this.vars) });
          if (this.history.length > 500) this.history.shift();
          if (step.voice) this.playVoice(step.voice);
          this.showLine(step);
          this.save(); this.setStatus(); return;
        }
        if (step.op === 'end') { this.state.index++; this.finish(); return; }
        throw new Error('不支持的剧情指令：' + step.op);
      }
      throw new Error('剧情跳转异常。');
    } catch (error) {
      if (!this.destroyed && generation === this.generation) this.fail(error);
    }
  }

  showLine(step: any) {
    if (this.typing) { clearTimeout(this.typing); this.typing = null; }
    this.speaker.textContent = step.speaker || '';
    this.speaker.hidden = !step.speaker;
    this.fullText = String(step.text || '');
    this.text.textContent = '';
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || this.fullText.length > 2000) { this.reveal(); return; }
    const letters = Array.from(this.fullText); let index = 0;
    const generation = this.generation;
    const tick = () => {
      if (this.destroyed || generation !== this.generation) return;
      this.text.textContent = letters.slice(0, ++index).join('');
      if (index < letters.length) this.typing = setTimeout(tick, 24);
      else { this.typing = null; this.reveal(); }
    };
    tick();
  }

  reveal() {
    if (this.typing) { clearTimeout(this.typing); this.typing = null; }
    if (this.fullText) this.text.textContent = this.fullText;
  }

  showChoices(step: any) {
    this.choices.replaceChildren();
    this.dialogue.classList.remove('lily-dialogue-hidden');
    this.dialogue.hidden = false;
    for (const option of step.options || []) {
      const button = node('button', 'lily-choice secondary-button', option.text || '继续');
      button.type = 'button';
      button.addEventListener('click', () => {
        if (this.destroyed) return;
        this.pendingChoice = false; this.choices.replaceChildren();
        try {
          if (option.goto) this.target(option.goto, false);
          else if (option.gosub) this.target(option.gosub, true);
          else this.state.index++;
          this.save(); this.run();
        } catch (error) { this.fail(error); }
      }, { signal: this.events.signal });
      this.choices.append(button);
    }
    this.lineNumber++;
    this.setStatus();
  }

  advance() {
    if (!this.data || this.finished || this.pendingChoice) return;
    if (this.typing) { this.reveal(); return; }
    this.run();
  }

  previous() {
    if (!this.data || this.pendingChoice) return;
    if (this.typing) { this.reveal(); return; }
    if (this.history.length < 2) return;
    this.history.pop();
    const snapshot = this.history.pop()!;
    this.restore(snapshot);
  }

  restart() {
    if (!this.data) return;
    this.generation++; this.reveal(); this.stopAudio(); this.clearActors(); this.setBackground(null);
    this.dialogue.classList.remove('lily-dialogue-hidden'); this.choices.replaceChildren(); this.speaker.hidden = true; this.text.textContent = '';
    this.vars.clear(); this.callStack = []; this.history = []; this.lineNumber = 0; this.finished = false; this.pendingChoice = false;
    this.state = { script: this.data.start, index: 0 };
    try { localStorage.removeItem(this.positionKey); } catch (error) { console.debug('イヴンタイト 进度清理失败', error); }
    this.run();
  }

  finish() {
    this.finished = true; this.reveal(); this.stopVoice(); this.choices.replaceChildren();
    this.setStatus();
  }

  fail(error: any) {
    this.failMessage = error?.message || String(error);
    this.status.textContent = this.failMessage;
    this.status.setAttribute('role', 'alert');
    this.onError(error instanceof Error ? error : new Error(this.failMessage));
  }
  failMessage = '';

  fileOf(assetId: string | null | undefined) {
    if (!assetId) return null;
    const item = this.media[assetId];
    return item?.file ? this.asset(item.file) : null;
  }

  setBackground(assetId: string | null) {
    const url = this.fileOf(assetId);
    if (url) { this.backdrop.src = url; this.backdrop.hidden = false; }
    else { this.backdrop.hidden = true; this.backdrop.removeAttribute('src'); }
  }

  setCharacter(step: any) {
    const url = this.fileOf(step.asset);
    const existing = this.actorNodes.get(step.actor);
    if (!url) {
      if (existing) { existing.remove(); this.actorNodes.delete(step.actor); }
      return;
    }
    const image = existing || node('img', 'lily-actor');
    image.alt = '';
    image.src = url;
    image.style.left = Number(step.x ?? 50) + '%';
    image.style.bottom = (-Number(step.y ?? 0)) + 'px';
    if (!existing) { this.actors.append(image); this.actorNodes.set(step.actor, image); }
  }

  removeActor(actor: string) {
    const existing = this.actorNodes.get(actor);
    if (existing) { existing.remove(); this.actorNodes.delete(actor); }
  }

  clearActors() {
    for (const image of this.actorNodes.values()) image.remove();
    this.actorNodes.clear();
  }

  playBgm(assetId: string | null, loop: boolean) {
    this.stopTrack('bgm');
    const url = this.fileOf(assetId);
    if (!url) return;
    const audio = new Audio(url); audio.loop = loop; audio.volume = 0.45;
    this.tracks.set('bgm', audio); audio.play().catch(() => {});
  }

  playVoice(assetId: string | null) {
    this.stopTrack('voice');
    const url = this.fileOf(assetId);
    if (!url) return;
    const audio = new Audio(url); audio.volume = 0.9;
    this.tracks.set('voice', audio); audio.play().catch(() => {});
  }

  stopVoice() { this.stopTrack('voice'); }

  playSfx(assetId: string | null) {
    const url = this.fileOf(assetId);
    if (!url) return;
    const audio = new Audio(url); audio.volume = 0.6;
    this.sounds.add(audio);
    audio.addEventListener('ended', () => this.sounds.delete(audio));
    audio.play().catch(() => { this.sounds.delete(audio); });
  }

  stopTrack(track: string) {
    const audio = this.tracks.get(track);
    if (!audio) return;
    audio.pause(); audio.removeAttribute('src'); this.tracks.delete(track);
  }

  stopAudio() {
    for (const track of [...this.tracks.keys()]) this.stopTrack(track);
    for (const audio of this.sounds) { audio.pause(); audio.removeAttribute('src'); }
    this.sounds.clear();
  }

  tokenize(expression: string) {
    const tokens: string[] = [], regex = /\s*(\|\||&&|==|!=|>=|<=|[()!<>+\-*/]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s()!<>=&|]+)/y;
    let match: RegExpExecArray | null, index = 0;
    while (index < expression.length) {
      regex.lastIndex = index; match = regex.exec(expression);
      if (!match) { index++; continue; }
      if (match[1]) tokens.push(match[1]);
      index = regex.lastIndex;
    }
    return tokens;
  }

  evalExpr(expression: string): StoryValue {
    const raw = String(expression ?? '').trim();
    if (!raw) return false;
    const tokens = this.tokenize(raw); let cursor = 0;
    const peek = () => tokens[cursor], take = () => tokens[cursor++];
    const literal = (token: string) => {
      if (token === 'true') return true;
      if (token === 'false') return false;
      if (token === 'null') return null;
      if (/^["']/.test(token)) { try { return JSON.parse(token[0] === "'" ? '"' + token.slice(1, -1).replace(/"/g, '\\"') + '"' : token); } catch { return token.slice(1, -1); } }
      if (/^-?\d+(?:\.\d+)?$/.test(token)) return Number(token);
      return this.vars.has(token) ? this.vars.get(token) : false;
    };
    const primary = (): StoryValue => {
      const token = take();
      if (token === undefined) return false;
      if (token === '!') return !this.truthy(primary());
      if (token === '(') { const value = or(); if (peek() === ')') take(); return value; }
      if (token === '-') return -Number(primary());
      return literal(token);
    };
    const compare = (): StoryValue => {
      let value = primary();
      while (['<', '>', '<=', '>=', '==', '!='].includes(peek())) {
        const op = take(), right = primary();
        if (op === '==') value = value === right || String(value) === String(right);
        else if (op === '!=') value = value !== right && String(value) !== String(right);
        else if (op === '<') value = Number(value) < Number(right);
        else if (op === '>') value = Number(value) > Number(right);
        else if (op === '<=') value = Number(value) <= Number(right);
        else value = Number(value) >= Number(right);
      }
      return value;
    };
    const and = (): StoryValue => { let value = compare(); while (peek() === '&&') { take(); const right = compare(); value = this.truthy(value) ? right : false; } return value; };
    const or = (): StoryValue => { let value = and(); while (peek() === '||') { take(); const right = and(); value = this.truthy(value) ? value : right; } return value; };
    return or();
  }

  truthy(value: unknown) {
    if (typeof value === 'string') return value.length > 0 && value !== 'false' && value !== '0';
    return !!value;
  }

  assign(expression: string) {
    const match = /^([A-Za-z_][\w.]*)\s*=\s*(.*)$/.exec(String(expression ?? '').trim());
    if (!match) return;
    this.vars.set(match[1], this.evalExpr(match[2]));
  }

  destroy() {
    this.destroyed = true; this.generation++; this.reveal(); this.stopAudio(); this.events.abort(); this.toolbar.destroy();
    this.host.replaceChildren();
  }
}
