import profile from './profile.ts';
import { MaokarinxStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('maokarinx', {
  ...profile,
  storyHostId: 'maokarinx-reader',
  storyEngine: () => 'maokarinx',
  createStoryPlayer: (host, options) => new MaokarinxStoryPlayer(host, options)
});
