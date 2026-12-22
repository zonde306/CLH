import profile from './profile.ts';
import { MissStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('miss-midnight', {
  ...profile,
  storyHostId: 'miss-reader',
  storyEngine: () => 'miss-midnight-index',
  createStoryPlayer: (host, options) => new MissStoryPlayer(host, options)
});
