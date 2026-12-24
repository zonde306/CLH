import profile from './profile.ts';
import { EdensgrenzeStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('edensgrenzex', {
  ...profile,
  storyHostId: 'edensgrenze-reader',
  storyEngine: () => 'eg-story',
  createStoryPlayer: (host: HTMLElement, options: any) => new EdensgrenzeStoryPlayer(host, options)
});
