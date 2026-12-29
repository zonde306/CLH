import profile from './profile.ts';
import { YokujoPlayer } from './player.ts';
import { YokujoStoryPlayer, type StoryPlayerOptions } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('yokujobyoinx', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: StoryPlayerOptions) => new YokujoStoryPlayer(host, options),
  });
}

(globalThis as Record<string, unknown>).__yokujoDebug = { YokujoPlayer, YokujoStoryPlayer };
