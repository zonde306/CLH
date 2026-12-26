import profile from './profile.ts';
import { DetarikiCatalogView } from './character-view.ts';
import { DetarikiStoryPlayer } from './story-player.ts';

const prepareLibrary = (library: any) => {
  for (const m of library?.skeletons || []) m.kind = 'portrait';
  return library;
};

(globalThis as any).CharacterVault.register('detarikiz', {
  ...profile,
  prepareLibrary,
  createView: (api: any) => new DetarikiCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any) => new DetarikiStoryPlayer(host, options),
});
