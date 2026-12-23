import path from 'node:path';
import { readJson, writeJson } from './source.ts';

const SCOPES: Record<string, { label: string; phase: string }> = {
  all: { label: '角色全部资源', phase: 'all' },
  portraits: { label: '立绘', phase: 'portraits' },
  cg: { label: 'CG', phase: 'cg' },
  motions: { label: '动态模型', phase: 'motions' },
  voices: { label: '语音 / 音乐', phase: 'voices' },
  stories: { label: '剧情', phase: 'stories' }
};

function readCatalog(root: string): any {
  return readJson(path.join(root, 'metadata/catalog.json'), {
    characters: [], stories: [], backgrounds: [], cgs: [], audio: [], rarities: [], speakerMap: {}
  });
}

function canonicalId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (['main', 'event', 'gallery', 'audio'].includes(id)) return id;
  return /^\d{5}$/.test(id) ? id : null;
}

function collectionScope(value: unknown): string {
  if (typeof value !== 'string' || !SCOPES[value]) throw new Error('收集范围有误。');
  return value;
}

function scopeInfo(scope: string) {
  return SCOPES[scope] || SCOPES.all;
}

function filterCatalog(catalog: any, ablist: any, version: any, baseVersion: string) {
  const { resolveBundle } = require('./source.ts');
  const exists = (logical: string) => Boolean(logical && resolveBundle(ablist, logical, version, baseVersion));
  const stageModels = Object.fromEntries(Object.entries(catalog.stageModels || {}).filter(([, model]: any) => exists(model.logical)));
  const characters = (catalog.characters || []).map((character: any) => {
    const portraits = (character.portraits || []).filter((portrait: any) => exists(portrait.logical));
    const voices = (character.voices || []).filter((voice: any) => exists(voice.logical));
    const characterStageModels = (character.stageModels || []).filter((model: any) => exists(model.logical));
    return {
      ...character,
      iconLogical: exists(character.iconLogical) ? character.iconLogical : '',
      thumbLogical: exists(character.thumbLogical) ? character.thumbLogical : '',
      portraits,
      stageModels: characterStageModels,
      voices
    };
  });
  const storyIds = new Set((catalog.stories || []).filter((story: any) => exists(story.logical)).map((story: any) => story.id));
  const stories = (catalog.stories || []).filter((story: any) => storyIds.has(story.id));
  const backgrounds = (catalog.backgrounds || []).filter((item: any) => exists(item.logical));
  const cgs = (catalog.cgs || []).filter((item: any) => exists(item.logical));
  const cgIds = new Set(cgs.map((item: any) => item.id));
  const audio = (catalog.audio || []).filter((item: any) => exists(item.logical));
  for (const character of characters) {
    if (character.kind === 'gallery') character.cg = (character.cg || []).filter((id: string) => cgIds.has(id));
  }
  return { ...catalog, stageModels, characters, stories, backgrounds, cgs, audio };
}

export { SCOPES, readCatalog, canonicalId, collectionScope, scopeInfo, filterCatalog, writeJson };
