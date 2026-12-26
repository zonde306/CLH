import profile from './profile.ts';
import { SapphirerCatalogView } from './character-view.ts';
import { SapphirerStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('sapphirer_rebirth', {
  ...profile,
  createView: (api: any) => new SapphirerCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any) => new SapphirerStoryPlayer(host, options),
});
