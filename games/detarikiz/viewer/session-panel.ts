/** In-web session popup for DETARIKI Z viewer (shows local cached session, allows copy / save / validate without console). */
export class DtkSessionPanel {
  private apiBase: string;
  private launcher: HTMLButtonElement | null = null;
  private dialog: HTMLDialogElement | null = null;
  private statusEl: HTMLElement | null = null;
  private ta: HTMLTextAreaElement | null = null;
  private inputTa: HTMLTextAreaElement | null = null;

  constructor(assetRoot: string) {
    const root = String(assetRoot || 'library/');
    this.apiBase = root.replace(/library\/?$/, 'api/');
    this.mount();
  }

  private mount() {
    if (document.getElementById('dtk-session-launcher')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'dtk-session-launcher';
    btn.className = 'secondary-button dtk-session-launcher';
    btn.textContent = '会话缓存';
    btn.title = '查看/复制本地缓存的官方会话参数，或保存新会话（无需 DevTools）';
    btn.addEventListener('click', () => void this.open());

    const dlg = document.createElement('dialog');
    dlg.id = 'dtk-session-dialog';
    dlg.className = 'discovery-dialog dtk-session-dialog';
    const inner = document.createElement('div');
    inner.className = 'dtk-session-body';
    const title = document.createElement('h3');
    title.textContent = 'でたりきZX 官方会话缓存';
    const desc = document.createElement('p');
    desc.className = 'note';
    desc.textContent = '点击「拉取新角色 / 更新目录」时，官方主数据接口需要会话参数（dmm_id 必填；session_id 可自动重新登录获取）。会话提取后已在本地 state/session.json 缓存一份，重启后也可直接复用。';
    const status = document.createElement('p');
    status.id = 'dtk-session-status';
    status.className = 'note dtk-session-status';
    status.setAttribute('aria-live', 'polite');
    const lbl1 = document.createElement('label');
    lbl1.className = 'note';
    lbl1.textContent = '本地已缓存的会话参数（可直接复制粘贴到目录拉取弹窗）：';
    const ta = document.createElement('textarea');
    ta.id = 'dtk-cached-session-text';
    ta.rows = 3;
    ta.readOnly = true;
    ta.spellcheck = false;
    const row1 = document.createElement('div');
    row1.className = 'dtk-session-btnrow';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.id = 'dtk-copy-cached-session';
    copyBtn.className = 'primary-button';
    copyBtn.textContent = '复制缓存会话参数';
    copyBtn.addEventListener('click', () => {
      const v = ta.value || '';
      const done = () => { copyBtn.textContent = '已复制 ✓'; status.textContent = '已复制缓存会话 JSON，可粘贴到「拉取新角色」输入框。'; setTimeout(() => { copyBtn.textContent = '复制缓存会话参数'; }, 2000); };
      let ok = false;
      try { ta.focus(); ta.select(); ok = document.execCommand('copy'); } catch { /* fallback */ }
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(v).then(done).catch(() => { if (ok) done(); else status.textContent = '请按 Ctrl+C 复制已选中文本。'; });
      else if (ok) done();
      else status.textContent = '文本已选中，请按 Ctrl+C 复制。';
    });
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'secondary-button';
    refreshBtn.textContent = '刷新状态';
    refreshBtn.addEventListener('click', () => void this.loadStatus());
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'secondary-button';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', () => dlg.close());
    row1.append(copyBtn, refreshBtn, closeBtn);

    const lbl2 = document.createElement('label');
    lbl2.className = 'note';
    lbl2.textContent = '手动验证并缓存新会话（粘贴游戏弹窗 JSON，或只填数字 dmm_id）：';
    const inputTa = document.createElement('textarea');
    inputTa.id = 'dtk-new-session-input';
    inputTa.rows = 2;
    inputTa.spellcheck = false;
    inputTa.placeholder = '{"dmm_id":"56183396"}';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.id = 'dtk-save-session-btn';
    saveBtn.className = 'secondary-button';
    saveBtn.textContent = '验证并缓存会话';
    saveBtn.addEventListener('click', () => void this.saveSession());

    inner.append(title, desc, status, lbl1, ta, row1, lbl2, inputTa, saveBtn);
    dlg.append(inner);
    document.body.append(btn, dlg);
    this.launcher = btn;
    this.dialog = dlg;
    this.statusEl = status;
    this.ta = ta;
    this.inputTa = inputTa;
  }

  async loadStatus() {
    if (!this.statusEl || !this.ta) return;
    try {
      const r = await fetch(`${this.apiBase}session`, { cache: 'no-store' });
      const j = await r.json();
      if (j.cached) {
        this.ta.value = j.sessionText || '';
        this.statusEl.textContent = `已缓存会话 ✓ dmm_id=${j.dmmId} session_id=${j.sessionPreview || '（将在拉取时自动登录刷新）'} 更新时间=${j.updatedAt}${j.running ? '（目录任务运行中）' : ''}`;
      } else {
        this.ta.value = '';
        this.statusEl.textContent = '本地暂无缓存会话。可输入数字 dmm_id 点下方按钮缓存（或先用「拉取新角色」对话框的提取代码获取）。';
      }
    } catch (e) {
      this.statusEl.textContent = '读取会话状态失败：' + (e instanceof Error ? e.message : String(e));
    }
  }

  async open() {
    if (!this.dialog) return;
    if (!this.dialog.open) this.dialog.showModal();
    await this.loadStatus();
  }

  async saveSession() {
    if (!this.inputTa || !this.statusEl) return;
    const val = this.inputTa.value.trim();
    if (!val) { this.statusEl.textContent = '请先输入会话 JSON 或数字 dmm_id。'; return; }
    this.statusEl.textContent = '正在验证并缓存会话…';
    try {
      const r = await fetch(`${this.apiBase}session`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionJson: val }),
      });
      const j = await r.json();
      if (!r.ok) { this.statusEl.textContent = '缓存失败：' + (j.error || `HTTP ${r.status}`); return; }
      await this.loadStatus();
      this.statusEl.textContent = `验证成功并已缓存到本地 ✓（${j.reusedSession ? '复用现有 session_id' : '已重新登录获取新 session_id'}）`;
    } catch (e) {
      this.statusEl.textContent = '缓存失败：' + (e instanceof Error ? e.message : String(e));
    }
  }

  destroy() {
    this.dialog?.remove();
    this.launcher?.remove();
    this.dialog = null; this.launcher = null;
  }
}
