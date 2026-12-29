import profile from './profile.ts';
import { DemoinnPlayer } from './player.ts';
import { DemoinnStoryPlayer } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

// SAFETY: CharacterVault is a global registered by the viewer shell before module.js loads.
const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('demoinn', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: ConstructorParameters<typeof DemoinnStoryPlayer>[1]) =>
      new DemoinnStoryPlayer(host, options),
  });
}

(globalThis as Record<string, unknown>).__demoinnDebug = { DemoinnPlayer, DemoinnStoryPlayer };
