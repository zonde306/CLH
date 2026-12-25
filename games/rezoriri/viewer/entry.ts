import profile from './profile.ts';
import { RezoririCatalogView } from './character-view.ts';
import { RezoririStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('rezoriri', {
  ...profile,
  createView: (api: any) => new RezoririCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new RezoririStoryPlayer(host, options, metadata),
});
