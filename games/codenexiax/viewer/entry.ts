import profile from './profile.ts';
import { CodenexiaPlayer } from './player.ts';
import { CodenexiaStoryPlayer, type StoryPlayerOptions } from './story-player.ts';

interface VaultGlobal { CharacterVault?: { register: (id: string, profile: unknown) => void } }

// SAFETY: CLH shell defines globalThis.CharacterVault before loading game module bundles.
const vault = (globalThis as VaultGlobal).CharacterVault;
if (vault?.register) {
  vault.register('codenexiax', {
    ...profile,
    createStoryPlayer: (host: HTMLElement, options: StoryPlayerOptions) =>
      new CodenexiaStoryPlayer(host, options),
  });
}

// SAFETY: 自动化 E2E 调试入口。
(globalThis as Record<string, unknown>).__codenexiaxDebug = { CodenexiaPlayer, CodenexiaStoryPlayer };
