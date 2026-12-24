import profile from './profile.ts';
import { EscalationHeroinesStoryPlayer } from './story-player.ts';

globalThis.CharacterVault.register('escalationheroines', {
  ...profile,
  storyHostId: 'escalationheroines-reader',
  storyEngine: () => 'escalationheroines',
  createStoryPlayer: (host: HTMLElement, options: any) => new EscalationHeroinesStoryPlayer(host, options)
});
