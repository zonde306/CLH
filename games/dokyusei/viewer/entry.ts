import profile from './profile.ts';
import { DokyuseiPlayer } from './player.ts';
import { DokyuseiStoryPlayer } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('dokyusei', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: ConstructorParameters<typeof DokyuseiStoryPlayer>[1]) =>
      new DokyuseiStoryPlayer(host, options),
  });
}

(globalThis as Record<string, unknown>).__dokyuseiDebug = { DokyuseiPlayer, DokyuseiStoryPlayer };
