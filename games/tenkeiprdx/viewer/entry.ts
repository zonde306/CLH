import profile from './profile.ts';
import { TenkeiCatalogView } from './character-view.ts';

declare const CharacterVault: any;

CharacterVault.register('tenkeiprdx', {
  ...profile,
  createView: (api: any) => new TenkeiCatalogView(api),
});
