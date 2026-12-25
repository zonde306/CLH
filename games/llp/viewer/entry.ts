import profile from './profile.ts';
import { LlpCatalogView } from './character-view.ts';
import { LlpStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('llp', {
  ...profile,
  createView: (api: any) => new LlpCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any) => new LlpStoryPlayer(host, options),
});
