import profile from './profile.ts';
import { OenshinStoryPlayer } from './player-source.ts';

(globalThis as any).CharacterVault.register('oenshinshix', {
  ...profile,
  storyHostId: 'oenshin-reader',
  storyEngine: () => 'oenshin-adv',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new OenshinStoryPlayer(host, options, metadata)
});
