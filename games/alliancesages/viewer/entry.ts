import profile from './profile.ts';
import { AllianceSagesCatalogView } from './character-view.ts';
import { AllianceSagesStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('alliancesages', {
  ...profile,
  createView: (api: any) => new AllianceSagesCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new AllianceSagesStoryPlayer(host, options, metadata),
});
