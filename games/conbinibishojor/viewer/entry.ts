import profile from './profile.ts';
import { ConbiniSpinePlayer } from './profile.ts';
import { ConbiniStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('conbinibishojor', {
  ...profile,
  Player: ConbiniSpinePlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) =>
    new ConbiniStoryPlayer(host, options as ConstructorParameters<typeof ConbiniStoryPlayer>[1], metadata),
});

// SAFETY: Expose debug hooks on globalThis for automated E2E diagnostics.
(globalThis as unknown as Record<string, unknown>).__conbiniDebug = {
  ConbiniSpinePlayer,
  ConbiniStoryPlayer,
};
