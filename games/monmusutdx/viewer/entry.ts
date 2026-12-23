import profile from './profile.ts';
import { Player } from './spine-player.ts';
import { MonmusuStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('monmusutdx', {
  ...profile,
  Player,
  storyHostId: 'monmusutdx-reader',
  storyEngine: () => 'monmusutdx',
  createStoryPlayer: (host, options) => new MonmusuStoryPlayer(host, options)
});
