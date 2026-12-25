import profile from './profile.ts';
import { KamiprorStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('kamipror', {
  ...profile,
  storyHostId: 'kamipror-reader',
  storyEngine: () => 'kamipror-script',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new KamiprorStoryPlayer(host, options, metadata)
});
