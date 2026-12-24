import profile from './profile.ts';
import { ArtwhirlStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('artwhirl_r', {
  ...profile,
  storyHostId: 'artwhirl-reader',
  storyEngine: () => 'artwhirl-script',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new ArtwhirlStoryPlayer(host, options, metadata)
});
