import profile from './profile.ts';
import { Player } from './spine-player.ts';
import { OtogiStoryPlayer } from './story-player.ts';
globalThis.CharacterVault.register('otogi-frontier', { ...profile, Player, storyHostId: 'otogi-reader', storyEngine: () => 'otogi', createStoryPlayer: (host, options) => new OtogiStoryPlayer(host, options) });
