import profile from './profile.ts';
import { StoryPlayer } from './story-player.ts';
import { installViewerEnhancements } from './character-view.ts';
import { loadSpine, SpineStage } from './spine-common.ts';
import { Player } from './player.ts';

declare global {
  interface Window {
    __osayuDebug?: Record<string, unknown>;
    CharacterVault?: {
      register(id: string, def: Record<string, unknown>): void;
    };
  }
}

const assetRoot = `/games/osayurrequest/library/`;
installViewerEnhancements(assetRoot);

window.CharacterVault?.register('osayurrequest', {
  ...profile,
  createStoryPlayer: (host: HTMLElement, options: any, storyMeta?: any) => new StoryPlayer(host, options, storyMeta),
});

window.__osayuDebug = { loadSpine, SpineStage, Player, StoryPlayer };
