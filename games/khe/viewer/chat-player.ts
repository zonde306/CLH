import type { AnyMap } from '../src/types.ts';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function senderName(row: AnyMap): string {
  const p4 = String(row.p4 || '').trim();
  if (p4) return p4;
  if (Number(row.role) === 1) return 'プレイヤー';
  const p3 = String(row.p3 || '').trim();
  if (p3) {
    const parts = p3.split(',');
    const last = parts[parts.length - 1];
    if (last && last !== '97' && last !== '1') return last.replace(/^ui_/, '');
  }
  return 'キャラクター';
}

export class ChatStoryPlayer {
  private host: HTMLElement;
  private root: HTMLDivElement | null = null;
  private listEl: HTMLDivElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private prevBtn: HTMLButtonElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;
  private autoBtn: HTMLButtonElement | null = null;
  private groupSelect: HTMLSelectElement | null = null;
  private rows: AnyMap[] = [];
  private shown = 0;
  private timer: number | null = null;
  private destroyed = false;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  async load(data: AnyMap): Promise<void> {
    this.destroyed = false;
    this.rows = (Array.isArray(data.rows) ? data.rows : []) as AnyMap[];
    this.shown = Math.min(1, this.rows.length);
    this.host.replaceChildren();

    const root = el('div', 'khe-chat');
    const bar = el('div', 'khe-chat-bar');
    const prevBtn = el('button', 'khe-btn', '上一条');
    prevBtn.type = 'button';
    const nextBtn = el('button', 'khe-btn primary', '下一条 ▶');
    nextBtn.type = 'button';
    const autoBtn = el('button', 'khe-btn', '自动播放');
    autoBtn.type = 'button';
    const endBtn = el('button', 'khe-btn', '显示全部');
    endBtn.type = 'button';
    const jumpLabel = el('label', 'khe-chat-jump');
    const groupSelect = el('select', 'khe-select');
    jumpLabel.append(el('span', '', '段落跳转 '), groupSelect);
    const statusEl = el('span', 'khe-chat-status', '');
    bar.append(prevBtn, nextBtn, autoBtn, endBtn, jumpLabel, statusEl);
    root.append(bar);

    const bgInfo = String(data.bgImg || data.popTxt || data.desc || '').trim();
    if (bgInfo) {
      const head = el('div', 'khe-chat-banner', String(data.popTxt || data.title || 'チャット剧情'));
      root.append(head);
    }

    const listEl = el('div', 'khe-chat-list');
    root.append(listEl);
    this.host.append(root);
    this.root = root;
    this.listEl = listEl;
    this.statusEl = statusEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.autoBtn = autoBtn;
    this.groupSelect = groupSelect;

    const groups: { id: string; label: string; rowIdx: number }[] = [];
    let lastGroup = '';
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      const g = String(r.group ?? i);
      const timeHeader = r.sendTime ? ` · ${String(r.sendTime)}` : '';
      const label = `${String(r.p4 || '') || '消息'} #${i + 1}`;
      if (g !== lastGroup || groups.length === 0 || (i % 50 === 0)) {
        groups.push({ id: String(i), label: `段落 ${g}（第 ${i + 1} 条）${timeHeader}`, rowIdx: i });
      } else if (i === 0) {
        groups.push({ id: String(i), label, rowIdx: i });
      }
      lastGroup = g;
    }
    for (const g of groups) {
      const opt = document.createElement('option');
      opt.value = String(g.rowIdx);
      opt.textContent = g.label;
      groupSelect.append(opt);
    }

    prevBtn.addEventListener('click', () => { this.stopAuto(); this.shown = Math.max(0, this.shown - 1); this.render(); });
    nextBtn.addEventListener('click', () => { this.stopAuto(); this.shown = Math.min(this.rows.length, this.shown + 1); this.render(); });
    endBtn.addEventListener('click', () => { this.stopAuto(); this.shown = this.rows.length; this.render(); });
    autoBtn.addEventListener('click', () => this.toggleAuto());
    groupSelect.addEventListener('change', () => {
      this.stopAuto();
      const idx = Number(groupSelect.value || 0);
      this.shown = Math.min(this.rows.length, Math.max(0, idx + 1));
      this.render(true);
    });
    this.render();
  }

  private toggleAuto(): void {
    if (this.timer !== null) {
      this.stopAuto();
      return;
    }
    if (this.autoBtn) { this.autoBtn.textContent = '暂停自动'; this.autoBtn.classList.add('active'); }
    this.timer = window.setInterval(() => {
      if (this.destroyed) { this.stopAuto(); return; }
      if (this.shown >= this.rows.length) { this.stopAuto(); return; }
      this.shown++;
      this.render();
    }, 1700);
  }

  private stopAuto(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.autoBtn) { this.autoBtn.textContent = '自动播放'; this.autoBtn.classList.remove('active'); }
  }

  private render(jumpScroll = false): void {
    const list = this.listEl;
    if (!list) return;
    list.replaceChildren();
    const count = Math.min(this.shown, this.rows.length);
    let prevGroup = '';
    for (let i = 0; i < count; i++) {
      const r = this.rows[i];
      const g = String(r.group ?? i);
      const sendTime = String(r.sendTime || '').trim();
      if (sendTime && (i === 0 || sendTime !== String(this.rows[i - 1].sendTime || ''))) {
        list.append(el('div', 'khe-chat-time', sendTime));
      } else if (g !== prevGroup && i > 0) {
        // 组分隔不额外占空间，保持聊天连续感
      }
      prevGroup = g;

      const isPlayer = Number(r.role) === 1;
      const wrap = el('div', `khe-chat-row${isPlayer ? ' me' : ' npc'}`);
      const name = senderName(r);
      if (!isPlayer) {
        const avatar = el('div', 'khe-chat-avatar', name.slice(0, 1));
        wrap.append(avatar);
      }
      const col = el('div', 'khe-chat-bubble-col');
      col.append(el('div', 'khe-chat-name', name));
      const bubble = el('div', `khe-chat-bubble${isPlayer ? ' me-bubble' : ''}`, String(r.content || r.text || ''));
      col.append(bubble);
      wrap.append(col);
      list.append(wrap);
    }
    if (this.statusEl) this.statusEl.textContent = `${count} / ${this.rows.length} 条`;
    if (this.prevBtn) this.prevBtn.disabled = count <= 0;
    if (this.nextBtn) this.nextBtn.disabled = count >= this.rows.length;
    if (this.groupSelect) {
      const opts = Array.from(this.groupSelect.options);
      for (let i = opts.length - 1; i >= 0; i--) {
        if (Number(opts[i].value) < count) { this.groupSelect.value = opts[i].value; break; }
      }
    }
    void jumpScroll;
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  }

  fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.host.replaceChildren(el('p', 'khe-error', `剧情加载失败：${msg}`));
  }

  destroy(): void {
    this.destroyed = true;
    this.stopAuto();
    this.root?.remove();
    this.root = null;
  }
}
