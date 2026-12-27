import profile from './profile.ts';
import { OresekaCatalogView } from './character-view.ts';
import { OresekaStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('oreseka', {
  ...profile,
  createView: (api: unknown) => new OresekaCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => new OresekaStoryPlayer(host, options, metadata),
});

// SAFETY: Expose debug hooks on globalThis for automated E2E diagnostics.
(globalThis as unknown as Record<string, unknown>).__oresekaDebug = {
  OresekaSpinePlayer: profile.Player, OresekaStoryPlayer, OresekaCatalogView,
};
