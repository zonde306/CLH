import profile from './profile.ts';
import { SinPhantomPlayer } from './player.ts';
import { SinPhantomStoryPlayer } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('thesinphantom', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: ConstructorParameters<typeof SinPhantomStoryPlayer>[1]) =>
      new SinPhantomStoryPlayer(host, options),
  });
}

(globalThis as Record<string, unknown>).__thesinphantomDebug = { SinPhantomPlayer, SinPhantomStoryPlayer };
