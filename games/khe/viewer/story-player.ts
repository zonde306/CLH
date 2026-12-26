import type { AnyMap } from '../src/types.ts';
import { ChatStoryPlayer } from './chat-player.ts';
import { HSceneStoryPlayer } from './h-player.ts';

/** 壳层统一剧情入口：按剧情 JSON 的 kind 分发到 H 场景时间轴播放器或聊天剧情播放器。 */
export class KheStoryPlayer {
  private host: HTMLElement;
  private options: AnyMap;
  private metadata: AnyMap;
  private inner: { load(d: AnyMap): Promise<void>; destroy(): void; fail?(e: unknown): void } | null = null;

  constructor(host: HTMLElement, options: AnyMap, metadata: AnyMap) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
  }

  async load(data: AnyMap): Promise<void> {
    this.inner?.destroy();
    if (data?.kind === 'h-scene' || this.metadata?.category === 'h-scene') {
      this.inner = new HSceneStoryPlayer(this.host, this.options, this.metadata);
    } else {
      this.inner = new ChatStoryPlayer(this.host);
    }
    await this.inner.load(data);
  }

  fail(err: unknown): void {
    if (this.inner?.fail) this.inner.fail(err);
    else {
      const p = document.createElement('p');
      p.className = 'khe-error';
      p.textContent = `加载失败：${err instanceof Error ? err.message : String(err)}`;
      this.host.replaceChildren(p);
    }
  }

  destroy(): void {
    this.inner?.destroy();
    this.inner = null;
  }
}
