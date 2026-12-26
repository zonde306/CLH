import '@pixi/unsafe-eval';
import profile from './profile.ts';
import { Player, resolveMediaUrl } from './dragonbones.ts';
import { StoryPlayer } from './story-player.ts';
import { installViewerEnhancements } from './character-view.ts';

import type { AnyMap } from '../src/source.ts';

declare global {
  interface Window {
    __yuushaxDebug?: { [key: string]: unknown };
    CharacterVault?: {
      register(id: string, def: Record<string, unknown>): void;
    };
  }
}

const assetRoot = '/games/yuushax/library/';
installViewerEnhancements(assetRoot, assetRoot.replace(/library\/$/, 'api/'));

window.CharacterVault?.register('yuushax', {
  ...profile,
  createStoryPlayer: (host: HTMLElement, options: AnyMap, storyMeta?: AnyMap) => new StoryPlayer(host, options, storyMeta),
});

window.__yuushaxDebug = { Player, StoryPlayer, resolveMediaUrl, profile };
