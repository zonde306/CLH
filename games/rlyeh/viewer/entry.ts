import profile from './profile.ts';
import { Player } from './spine-player.ts';
import { RlyehStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('rlyeh', {
  ...profile,
  Player,
  storyHostId: 'rlyeh-reader',
  storyEngine: () => 'rlyeh',
  createStoryPlayer: (host, options) => new RlyehStoryPlayer(host, options)
});
