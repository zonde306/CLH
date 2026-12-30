import profile from './profile.ts';
import { KyonyuCatalogView } from './character-view.ts';
import { KyonyuStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('kyonyuburstx', {
  ...profile,
  createView: (api: any) => new KyonyuCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new KyonyuStoryPlayer(host, options, metadata),
});
