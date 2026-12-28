import profile from './profile.ts';
import { SakuraPlayer } from './player.ts';
import { SakuraStoryPlayer } from './story-player.ts';
import { installSelfHeal } from './character-view.ts';

let lastStoryPlayer: SakuraStoryPlayer | null = null;

// SAFETY: CLH shell defines window.CharacterVault.register synchronously before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('sakuranokoix', {
  ...profile,
  Player: SakuraPlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => {
    const player = new SakuraStoryPlayer(host, options, metadata);
    lastStoryPlayer = player;
    const originalDestroy = player.destroy.bind(player);
    player.destroy = () => {
      originalDestroy();
      if (lastStoryPlayer === player) lastStoryPlayer = null;
    };
    return player;
  },
});

installSelfHeal();

// SAFETY: namespaced debug handle read by browser E2E assertions.
(globalThis as unknown as Record<string, unknown>).__sakuraDebug = {
  SakuraPlayer,
  SakuraStoryPlayer,
  currentStoryPlayer: () => lastStoryPlayer,
};
