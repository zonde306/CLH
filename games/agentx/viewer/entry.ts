import profile from './profile.ts';
import { AgentXCatalogView } from './character-view.ts';
import { AgentXStoryPlayer } from './story-player.ts';
import { AgentXChatPlayer } from './chat-player.ts';

// SAFETY: CLH shell defines globalThis.CharacterVault.register before loading game module bundles.
const vault = (globalThis as unknown as { CharacterVault: { register: (id: string, p: unknown) => void } }).CharacterVault;

vault.register('agentx', {
  ...profile,
  createView: (api: AgentXCatalogView['api']) => new AgentXCatalogView(api),
  createStoryPlayer: (host: HTMLElement, options: never, metadata?: { kind?: string; title?: string; character?: string }) => {
    if (metadata?.kind === 'chat') return new AgentXChatPlayer(host, options, metadata);
    return new AgentXStoryPlayer(host, options, metadata);
  },
});

// SAFETY: Expose debug hooks for automated E2E diagnostics only.
(globalThis as unknown as Record<string, unknown>).__axDebug = { Player: profile.Player, AgentXStoryPlayer, AgentXChatPlayer };
