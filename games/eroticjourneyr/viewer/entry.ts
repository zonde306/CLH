import profile, { EjrSpinePlayer } from './profile.ts';
import { EjrStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('eroticjourneyr', {
  ...profile,
  Player: EjrSpinePlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) =>
    new EjrStoryPlayer(host, options as ConstructorParameters<typeof EjrStoryPlayer>[1], metadata),
});

// SAFETY: Expose debug hooks on globalThis for automated E2E diagnostics.
(globalThis as unknown as Record<string, unknown>).__ejrDebug = {
  EjrSpinePlayer,
  EjrStoryPlayer,
};
