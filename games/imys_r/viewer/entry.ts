import profile from './profile.ts';
import { ImysStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('imys_r', {
  ...profile,
  storyHostId: 'imys-reader',
  storyEngine: () => 'imys-r',
  createStoryPlayer: (host, options) => new ImysStoryPlayer(host, options)
});
