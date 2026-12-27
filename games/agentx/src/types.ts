export interface CharacterInfo {
  id: string;
  name: string;
  nameJa?: string;
  nameZh?: string;
  nameEn?: string;
  icon?: string;
  iconKey?: string;
  bio?: string;
  rarityId?: number | null;
  portraits: Array<{ phase: string; label: string; model?: string }>;
  cg: Array<{ id: string; label: string; file: string; key?: string }>;
  cgAvailable?: boolean;
  hasDynamicCg?: boolean;
  motions: Array<Record<string, unknown>>;
  voiceKeys: string[];
  voices: Array<{ id: string; label: string; group?: string; tag: string; file: string }>;
  voiceAvailable?: boolean;
  storyCount?: number;
  storyAvailable?: boolean;
  collected?: boolean;
  collectedScopes?: Record<string, boolean>;
}
