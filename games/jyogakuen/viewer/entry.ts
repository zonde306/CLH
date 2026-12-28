import profile from './profile.ts';
import { JyogakuenStoryPlayer } from './story-player.ts';

let lastStoryPlayer: JyogakuenStoryPlayer | null = null;

// SAFETY: CLH shell defines window.CharacterVault.register synchronously before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('jyogakuen', {
  ...profile,
  storyHostId: 'jyogakuen-reader',
  storyEngine: () => 'jyogakuen-script',
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => {
    const player = new JyogakuenStoryPlayer(host, options, metadata);
    lastStoryPlayer = player;
    const originalDestroy = player.destroy.bind(player);
    player.destroy = () => {
      originalDestroy();
      if (lastStoryPlayer === player) lastStoryPlayer = null;
    };
    return player;
  }
});

(globalThis as any).__jyogakuenDebug = {
  currentStoryPlayer: () => lastStoryPlayer
};
