import profile from './profile.ts';
import { TaimaninCatalogView } from './character-view.ts';
import { TaimaninStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('taimanin_rpgx', {
  ...profile,
  createView: (api: any) => new TaimaninCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any) => new TaimaninStoryPlayer(host, options),
});
