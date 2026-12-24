import profile from './profile.ts';
import { Player } from './spine-player.ts';
import { SweetHomeMaidStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('sweethomemaid_r', {
  ...profile,
  Player,
  storyHostId: 'shm-reader',
  storyEngine: () => 'shm-story',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new SweetHomeMaidStoryPlayer(host, options, metadata)
});
