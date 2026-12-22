import { StoryControls } from '../../../app/viewer/story-controls.ts';

const node = (tag: string, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = text;
  return item;
};

export class MissStoryPlayer {
  host: HTMLElement;
  positionKey: string;
  onError: (error: Error) => void;
  events = new AbortController();
  stage = node('div', 'miss-stage');
  group = node('span', 'miss-group');
  label = node('span', 'miss-label');
  title = node('strong', 'miss-title');
  description = node('p', 'miss-description');
  heading = node('div', 'miss-heading');
  status = node('span', 'miss-position', '正在读取剧情…');
  toolbar: StoryControls;
  episodes: any[] = [];
  index = 0;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.positionKey = options.positionKey || 'miss-midnight-story-position';
    this.onError = options.onError || (() => {});
    host.classList.add('miss-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '午夜少女R 主线与活动剧情简介');
    this.heading.append(this.group, this.label);
    this.stage.append(this.heading, this.title, this.description);
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'miss-reader-footer', position: this.status, onError: this.onError });
    this.toolbar.previous.textContent = '上一话';
    this.toolbar.next.textContent = '下一话';
    this.toolbar.restart.textContent = '从头阅览';
    for (const button of [this.toolbar.previous, this.toolbar.next, this.toolbar.restart]) {
      button.setAttribute('aria-label', button.textContent || '');
    }
    host.replaceChildren(this.stage, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.step(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
    else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.groups)) throw new Error('午夜少女R 剧情索引无效。');
    const episodes: any[] = [];
    for (const group of data.groups) {
      if (!group || !Array.isArray(group.episodes)) continue;
      for (const episode of group.episodes) {
        if (!episode) continue;
        episodes.push({
          groupName: group.story_name || '',
          storyTabType: group.story_tab_type ?? null,
          episode_title: episode.episode_title || '',
          episode_desc: episode.episode_desc || '',
          label: episode.label || '',
          h: Boolean(episode.h)
        });
      }
    }
    this.episodes = episodes;
    let saved = 0;
    try {
      const raw = JSON.parse(localStorage.getItem(this.positionKey) || 'null');
      if (Number.isInteger(raw)) saved = raw;
      else if (raw && Number.isInteger(raw.index)) saved = raw.index;
    } catch { saved = 0; }
    this.index = episodes.length ? Math.min(Math.max(0, saved), episodes.length - 1) : 0;
    this.render();
    this.save();
  }

  save() {
    try { localStorage.setItem(this.positionKey, JSON.stringify({ index: this.index })); } catch { /* Ignore unavailable storage. */ }
  }

  step(delta: number) {
    if (!this.episodes.length) return;
    const next = Math.min(Math.max(0, this.index + delta), this.episodes.length - 1);
    if (next === this.index) return;
    this.index = next;
    this.render();
    this.save();
  }

  restart() {
    if (!this.episodes.length) return;
    this.index = 0;
    this.render();
    this.save();
  }

  render() {
    if (!this.episodes.length) {
      this.group.textContent = '午夜少女R';
      this.label.textContent = '';
      this.title.textContent = '暂无剧情简介';
      this.description.textContent = '剧情索引为空。';
      this.status.textContent = '暂无剧情';
      this.toolbar.previous.disabled = true;
      this.toolbar.next.disabled = true;
      this.toolbar.restart.disabled = true;
      return;
    }
    const episode = this.episodes[this.index];
    this.group.textContent = episode.groupName || '剧情';
    this.label.textContent = [episode.label, episode.h ? 'H' : ''].filter(Boolean).join(' · ');
    this.title.textContent = episode.episode_title || `第 ${this.index + 1} 话`;
    this.description.textContent = episode.episode_desc || '暂无简介。';
    this.status.textContent = `第 ${this.index + 1} / ${this.episodes.length} 话`;
    this.toolbar.previous.disabled = this.index <= 0;
    this.toolbar.next.disabled = this.index >= this.episodes.length - 1;
    this.toolbar.restart.disabled = false;
  }

  fail(error: any) {
    const message = error?.message || String(error);
    this.status.textContent = message;
    this.status.setAttribute('role', 'alert');
    this.onError(error instanceof Error ? error : new Error(message));
  }

  destroy() {
    this.destroyed = true;
    this.events.abort();
    this.toolbar.destroy();
    this.host.classList.remove('miss-reader');
    this.host.removeAttribute('aria-label');
    this.host.replaceChildren();
  }
}
