import profile from './profile.ts';
import { SenmetsuPlayer } from './player.ts';
import { SenmetsuStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register synchronously before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('senmetsu_kikor', {
  ...profile,
  Player: SenmetsuPlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => new SenmetsuStoryPlayer(host, options, metadata),
});
