import { makeMediaResolver, assetUrl } from './spine41.ts';
import { StoryControls } from '../../../app/viewer/story-controls.ts';

interface ChatChoice { text: string; textZh?: string; next: number }
interface ChatNode {
  id: number;
  side: number;
  text: string;
  textZh?: string;
  gallery?: string;
  next?: number;
  choices?: ChatChoice[];
}
interface ChatDoc {
  kind: 'chat';
  id: string;
  title: string;
  titleZh: string;
  charId?: string;
  character: string;
  rewardCgs?: string[];
  nodes: ChatNode[];
}
export interface PlayerOptions {
  asset?: (file: string) => string;
  assetRoot?: string;
  positionKey?: string;
  library?: Record<string, unknown>;
  characterName?: (cid: string) => string;
  onError?: (error: Error) => void;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export class AgentXChatPlayer {
  host: HTMLElement;
  options: PlayerOptions;
  metadata: { title?: string; character?: string };
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  events = new AbortController();
  lang: 'zh' | 'ja' = 'zh';
  doc: ChatDoc | null = null;
  nodeMap = new Map<number, ChatNode>();
  currentChoicesNode: ChatNode | null = null;
  pendingFrom = -1;

  rootEl = h('div', 'ax-chat');
  scrollEl = h('div', 'ax-chat-scroll');
  choicesEl = h('div', 'ax-chat-choices');
  controls: StoryControls;
  posEl = h('span', 'ax-pos');
  statusEl = h('div', 'ax-chat-status', '加载中…');
  cgStripEl = h('div', 'ax-chat-cg-strip');
  visitedCount = 0;
  bubbleRecords: Array<{ text: string; textZh: string; gallery?: string; isPlayer: boolean }> = [];

  avatarEl = h('img', 'ax-chat-avatar');
  titleEl = h('div');
  subEl = h('div');
  langBtn: HTMLButtonElement;

  constructor(host: HTMLElement, options: PlayerOptions = {}, metadata: { title?: string; character?: string } = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    const header = h('div', 'ax-chat-header');
    this.avatarEl.alt = '角色头像';
    const titleBox = h('div', 'ax-chat-titlebox');
    this.titleEl.className = 'ax-chat-title';
    this.subEl.className = 'ax-chat-sub';
    titleBox.append(this.titleEl, this.subEl);
    const tools = h('div', 'ax-chat-tools');
    this.langBtn = h('button', 'secondary-button', '简中');
    this.langBtn.type = 'button';
    this.langBtn.dataset.lang = 'zh';
    this.langBtn.addEventListener('click', () => {
      this.lang = this.lang === 'zh' ? 'ja' : 'zh';
      this.langBtn.textContent = this.lang === 'zh' ? '简中' : '日文';
      this.langBtn.dataset.lang = this.lang;
      this.rerenderBubbles();
      if (this.currentChoicesNode) this.renderChoices(this.currentChoicesNode.choices || []);
    }, { signal: this.events.signal });
    tools.append(this.langBtn);
    header.append(this.avatarEl, titleBox, tools);

    const cgBar = h('div', 'ax-chat-cg-bar');
    cgBar.append(h('span', 'ax-chat-cg-bar-label', '结局 CG（点击放大）'), this.cgStripEl);

    const mid = h('div', 'ax-chat-body');
    mid.append(this.scrollEl, this.statusEl, this.choicesEl);

    this.controls = new StoryControls(host, {
      previous: () => this.restart(),
      next: () => this.continueNext(),
      restart: () => this.restart(),
    }, { position: this.posEl, onError: err => this.fail(err) });
    this.controls.previous.textContent = '重看开头';
    this.controls.next.textContent = '继续';

    this.rootEl.append(header, cgBar, mid, this.controls.element);
    this.host.replaceChildren(this.rootEl);
    // SAFETY: E2E diagnostic handle.
    (globalThis as unknown as Record<string, unknown>).__axLastChat = this;
    this.controls.previous.disabled = true;
    this.controls.next.disabled = true;
    this.controls.restart.disabled = false;
  }

  textOf(obj: { text: string; textZh?: string }): string {
    if (this.lang === 'zh') return obj.textZh || obj.text;
    return obj.text || obj.textZh || '';
  }

  async load(data: ChatDoc): Promise<void> {
    this.doc = data;
    this.nodeMap = new Map((data.nodes || []).map(n => [Number(n.id), n]));
    this.titleEl.textContent = this.lang === 'zh' ? (data.titleZh || data.title) : data.title;
    const cid = String(data.charId || data.character || this.metadata.character || '');
    this.subEl.textContent = `${cid ? `角色 ${cid} · ` : ''}分支私密对话（未解锁剧情可直接体验）`;
    this.loadAvatar(cid);
    this.renderCgStrip();
    this.controls.previous.disabled = true;
    this.controls.next.disabled = true;
    this.controls.restart.disabled = false;
    this.restart();
  }

  loadAvatar(cid: string): void {
    if (!cid) return;
    this.resolveMedia('icon', cid).then(r => {
      if ('file' in r && r.file && !this.events.signal.aborted) {
        this.avatarEl.src = assetUrl(this.assetRoot, r.file);
        for (const av of this.scrollEl.querySelectorAll<HTMLImageElement>('.ax-chat-bubble-avatar')) av.src = this.avatarEl.src;
      }
    }).catch(() => {});
  }

  renderCgStrip(): void {
    this.cgStripEl.replaceChildren();
    for (const key of this.doc?.rewardCgs || []) {
      const b = h('button', 'ax-chat-cg-thumb');
      b.type = 'button';
      b.dataset.galleryKey = key;
      b.title = `查看 CG ${key}`;
      const img = h('img');
      img.alt = key;
      img.loading = 'lazy';
      b.append(img);
      b.addEventListener('click', () => { this.showLightbox(key); }, { signal: this.events.signal });
      this.cgStripEl.append(b);
      this.resolveMedia('image', key).then(r => {
        if ('file' in r && r.file) img.src = assetUrl(this.assetRoot, r.file);
      }).catch(() => {});
    }
  }

  showLightbox(key: string): void {
    const old = this.rootEl.querySelector('.ax-lightbox');
    if (old) old.remove();
    const ov = h('div', 'ax-lightbox');
    ov.dataset.galleryKey = key;
    const img = h('img');
    img.alt = key;
    const closeBtn = h('button', 'secondary-button ax-lightbox-close', '关闭预览');
    closeBtn.type = 'button';
    const cap = h('div', 'ax-lightbox-cap', `CG ${key}（点击任意处关闭）`);
    ov.append(img, cap, closeBtn);
    ov.addEventListener('click', () => { ov.remove(); }, { signal: this.events.signal });
    this.rootEl.append(ov);
    this.resolveMedia('image', key).then(r => {
      if ('file' in r && r.file) img.src = assetUrl(this.assetRoot, r.file);
    }).catch(e => { cap.textContent = e instanceof Error ? e.message : String(e); });
  }

  restart(): void {
    this.scrollEl.replaceChildren();
    this.choicesEl.replaceChildren();
    this.bubbleRecords = [];
    this.visitedCount = 0;
    this.pendingFrom = -1;
    this.currentChoicesNode = null;
    const first = (this.doc?.nodes || [])[0];
    if (!first) { this.statusEl.textContent = '暂无聊天节点'; return; }
    this.statusEl.textContent = '对话开始';
    this.visitNode(first.id);
  }

  visitNode(id: number): void {
    this.pendingFrom = -1;
    const node = this.nodeMap.get(Number(id));
    if (!node) { this.showEndPanel('分支结束'); return; }
    this.visitedCount++;
    this.posEl.textContent = `已展示 ${this.visitedCount} 条 · 节点 ${node.id}`;
    this.choicesEl.replaceChildren();
    this.currentChoicesNode = null;

    if (node.side === 2) {
      if (node.choices && node.choices.length) {
        this.statusEl.textContent = '请选择回复：';
        this.controls.next.disabled = true;
        this.currentChoicesNode = node;
        this.renderChoices(node.choices);
        this.scrollBottom();
        return;
      }
      this.statusEl.textContent = '（你沉默地看着屏幕……）';
      this.scheduleContinue(node);
      return;
    }

    this.appendBubble(node.text, node.textZh || node.text, 'char', node.gallery);
    this.statusEl.textContent = node.gallery ? '对方发送了一张图片' : '对方发来消息';
    this.scheduleContinue(node);
  }

  renderChoices(choices: ChatChoice[]): void {
    this.choicesEl.replaceChildren();
    choices.forEach((ch, idx) => {
      const btn = h('button', 'ax-chat-choice secondary-button', this.textOf(ch));
      btn.type = 'button';
      btn.dataset.choiceIndex = String(idx);
      btn.dataset.nextStep = String(ch.next);
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.currentChoicesNode = null;
        this.appendBubble(ch.text, ch.textZh || ch.text, 'player');
        this.choicesEl.replaceChildren();
        this.statusEl.textContent = '对方正在输入…';
        this.controls.next.disabled = true;
        window.setTimeout(() => { if (!this.events.signal.aborted) this.visitNode(ch.next); }, 380);
      }, { signal: this.events.signal });
      this.choicesEl.append(btn);
    });
  }

  scheduleContinue(node: ChatNode): void {
    if (node.next === undefined || !this.nodeMap.has(node.next)) {
      this.controls.next.disabled = true;
      window.setTimeout(() => { if (!this.events.signal.aborted) this.showEndPanel('本段对话结束'); }, 800);
      return;
    }
    this.controls.next.disabled = false;
    const target = node.next;
    const delay = node.gallery ? 1250 : Math.min(1800, Math.max(650, this.textOf(node).length * 55));
    this.pendingFrom = node.id;
    window.setTimeout(() => {
      if (this.events.signal.aborted) return;
      if (this.pendingFrom === node.id) {
        this.pendingFrom = -1;
        this.controls.next.disabled = true;
        this.visitNode(target);
      }
    }, delay);
  }

  continueNext(): void {
    if (this.pendingFrom < 0) return;
    const node = this.nodeMap.get(this.pendingFrom);
    this.pendingFrom = -1;
    this.controls.next.disabled = true;
    if (node && node.next !== undefined) this.visitNode(node.next);
  }

  appendBubble(text: string, textZh: string, who: 'char' | 'player', gallery?: string): void {
    const rec = { text, textZh, gallery, isPlayer: who === 'player' };
    this.bubbleRecords.push(rec);
    this.scrollEl.append(this.renderOneBubble(rec));
    this.scrollBottom();
  }

  renderOneBubble(rec: { text: string; textZh: string; gallery?: string; isPlayer: boolean }): HTMLDivElement {
    const row = h('div', `ax-chat-row ${rec.isPlayer ? 'is-player' : 'is-char'}`);
    if (!rec.isPlayer) {
      const av = this.avatarEl.cloneNode(false) as HTMLImageElement;
      av.className = 'ax-chat-bubble-avatar';
      av.alt = '';
      if (this.avatarEl.src) av.src = this.avatarEl.src;
      row.append(av);
    }
    const b = h('div', `ax-bubble ${rec.isPlayer ? 'is-right' : 'is-left'}`);
    const txt = this.lang === 'zh' ? (rec.textZh || rec.text) : (rec.text || rec.textZh);
    if (txt) b.append(h('div', 'ax-bubble-text', txt));
    if (rec.gallery) {
      const galleryKey = rec.gallery;
      const card = h('div', 'ax-bubble-cg');
      card.dataset.galleryKey = galleryKey;
      const img = h('img');
      img.alt = galleryKey;
      img.loading = 'lazy';
      card.append(img);
      card.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.showLightbox(galleryKey);
      }, { signal: this.events.signal });
      b.append(card);
      this.resolveMedia('image', galleryKey).then(r => {
        if ('file' in r && r.file) img.src = assetUrl(this.assetRoot, r.file);
      }).catch(() => {});
    }
    row.append(b);
    return row;
  }

  rerenderBubbles(): void {
    const saved = this.bubbleRecords.slice();
    this.bubbleRecords = [];
    this.scrollEl.replaceChildren();
    for (const rec of saved) this.appendBubble(rec.text, rec.textZh, rec.isPlayer ? 'player' : 'char', rec.gallery);
    if (this.doc && !this.langBtn.textContent) return;
    this.titleEl.textContent = this.lang === 'zh' ? (this.doc?.titleZh || this.doc?.title || '') : (this.doc?.title || '');
  }

  showEndPanel(reason: string): void {
    this.pendingFrom = -1;
    this.statusEl.textContent = `${reason}。可点击上方 CG 预览查看奖励立绘，或探索其它对话分支。`;
    this.choicesEl.replaceChildren();
    const wrap = h('div', 'ax-chat-end-cgs');
    for (const key of this.doc?.rewardCgs || []) {
      const b = h('button', 'ax-chat-end-cg secondary-button', `查看结局 CG ${key}`);
      b.type = 'button';
      b.addEventListener('click', () => this.showLightbox(key), { signal: this.events.signal });
      wrap.append(b);
    }
    const restartBtn = h('button', 'secondary-button ax-chat-restart-btn', '重新游玩本聊天');
    restartBtn.type = 'button';
    restartBtn.addEventListener('click', () => this.restart(), { signal: this.events.signal });
    wrap.append(restartBtn);
    this.choicesEl.append(wrap);
    this.controls.next.disabled = true;
    this.scrollBottom();
  }

  scrollBottom(): void {
    this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
  }

  fail(error: Error): void {
    this.statusEl.textContent = error.message;
  }

  destroy(): void {
    this.events.abort();
    this.controls.destroy();
    this.rootEl.remove();
  }
}
