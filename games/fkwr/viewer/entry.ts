import profile from './profile.ts';
import { FkwrPlayer } from './player.ts';
import { FkwrStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register synchronously before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('fkwr', {
  ...profile,
  Player: FkwrPlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => new FkwrStoryPlayer(host, options, metadata),
});
