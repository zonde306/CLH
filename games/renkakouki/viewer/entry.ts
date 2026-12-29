import profile from './profile.ts';
import { RenkakoukiStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('renkakouki', {
  ...profile,
  storyHostId: 'renkakouki-reader',
  storyEngine: () => 'renkakouki',
  createStoryPlayer: (host: HTMLElement, options: any) => new RenkakoukiStoryPlayer(host, options),
});
