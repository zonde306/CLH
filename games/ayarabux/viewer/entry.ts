import profile from './profile.ts';
import { AyarabuxStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('ayarabux', {
  ...profile,
  storyHostId: 'ayarabux-reader',
  storyEngine: () => 'ayarabux',
  createStoryPlayer: (host: HTMLElement, options: any) => new AyarabuxStoryPlayer(host, options)
});
