import profile from './profile.ts';
import { SoulMaidenPlayer } from './player.ts';
import { SoulMaidenStoryPlayer } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

// SAFETY: CLH shell defines globalThis.CharacterVault before loading game module bundles.
const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('soulmaidenr', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: ConstructorParameters<typeof SoulMaidenStoryPlayer>[1]) =>
      new SoulMaidenStoryPlayer(host, options),
  });
}

// SAFETY: Debug hook used by automated E2E tests to inspect player internals.
(globalThis as Record<string, unknown>).__soulmaidenrDebug = { SoulMaidenPlayer, SoulMaidenStoryPlayer };
