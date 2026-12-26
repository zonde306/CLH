import profile from './profile.ts';
import { KheDragonBonesPlayer } from './dragonbones-player.ts';
import { KheStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('khe', {
  ...profile,
  Player: KheDragonBonesPlayer,
  storyHostId: 'khe-story-reader',
  storyEngine: () => 'khe-h-timeline',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new KheStoryPlayer(host, options, metadata)
});
