import profile from './profile.ts';
import { TechCronossCatalogView } from './character-view.ts';
import { TechCronossStoryPlayer } from './story-player.ts';

(globalThis as any).CharacterVault.register('techcronoss', {
  ...profile,
  createView: (api: any) => new TechCronossCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new TechCronossStoryPlayer(host, options, metadata),
});
