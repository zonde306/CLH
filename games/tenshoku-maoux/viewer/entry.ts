import profile from './profile.ts';
import { Player } from './spine-player.ts';
import { TenshokuStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('tenshoku-maoux', {
  ...profile,
  Player,
  storyHostId: 'tenshoku-maoux-reader',
  storyEngine: () => 'tenshoku-maoux',
  createStoryPlayer: (host: HTMLElement, options: any) => new TenshokuStoryPlayer(host, options)
});
