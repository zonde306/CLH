import '@pixi/unsafe-eval';
import { Player } from './dragonbones.ts';
import { profile } from './profile.ts';
import { StoryPlayer } from './story-player.ts';
import { installViewerEnhancements } from './character-view.ts';
import type { AnyMap } from '../src/source.ts';

// SAFETY: the host shell defines globalThis.CharacterVault before loading game modules.
const g = globalThis as { CharacterVault?: { register: (id: string, p: AnyMap) => void } };

if (g.CharacterVault) {
  g.CharacterVault.register('interx', {
    ...profile,
    Player,
    createStoryPlayer: (host: HTMLElement, options: AnyMap, metadata: AnyMap) => new StoryPlayer(host, options, metadata),
  });
}

installViewerEnhancements('/games/interx/library/', '/games/interx/api/');
// SAFETY: expose for E2E/direct diagnostics without altering shell globals.
(globalThis as { __interxPlayer?: typeof Player }).__interxPlayer = Player;

export { Player, profile };
