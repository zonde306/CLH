import profile from './profile.ts';
import { Player } from './live2d-player.ts';
import { StoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('siprj', {
  ...profile,
  Player,
  storyHostId: 'siprj-story-reader',
  storyEngine: () => 'siprj',
  createStoryPlayer: (host: HTMLElement, options: Record<string, unknown>, metadata: Record<string, unknown>) =>
    new StoryPlayer(host, options, metadata),
});
