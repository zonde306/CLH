import profile from './profile.ts';
import { IvnStoryPlayer } from './story-player.ts';
globalThis.CharacterVault.register('ivn', { ...profile, storyHostId: 'ivn-reader', storyEngine: () => 'ivn', createStoryPlayer: (host, options) => new IvnStoryPlayer(host, options) });
