import profile from './profile.ts';
import { LilyStoryPlayer } from './story-player.ts';
globalThis.CharacterVault.register('lily-ange', { ...profile, storyHostId: 'lily-reader', storyEngine: () => 'lily', createStoryPlayer: (host, options) => new LilyStoryPlayer(host, options) });
