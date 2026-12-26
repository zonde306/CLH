import profile from './profile.ts';
import { ZonenovaCatalogView } from './character-view.ts';
import { ZonenovaStoryPlayer } from './story-player.ts';
import { loadSpineFromMedia, makeMediaResolver } from './spine41.ts';

// SAFETY: CLH shell defines window.CharacterVault.register before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('zonenova', {
  ...profile,
  createView: (api: unknown) => new ZonenovaCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => new ZonenovaStoryPlayer(host, options, metadata),
});

// SAFETY: Expose debug hooks on globalThis for automated E2E diagnostics.
(globalThis as unknown as Record<string, unknown>).__znDebug = { loadSpineFromMedia, makeMediaResolver, Player: profile.Player, ZonenovaStoryPlayer, ZonenovaCatalogView };
