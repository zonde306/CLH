import path from 'node:path';
import { Resources, MASTER_BUNDLES, readJson, writeJson } from './resources.ts';
import { runUnity } from './unity.ts';

export function readCatalog(root: string) {
  return readJson(path.join(root, 'metadata/catalog.json'), { version: 2, game: 'monmusutdx', characters: [] });
}

export async function prepareCatalog(root: string, { resources = new Resources(root), refresh = false } = {}) {
  await resources.ensureAblist(refresh);
  const files: Record<string, string> = {};
  for (const [key, md5] of Object.entries(MASTER_BUNDLES)) {
    files[key] = await resources.get(md5, refresh);
  }
  const raw = await runUnity({ command: 'catalog', files });
  const voiceTitles: any[] = raw.voiceTitles || [];
  const titlesById = new Map(voiceTitles.map((item: any) => [Number(item.fileId), item.title]));
  const voiceIds = [...new Set<number>(voiceTitles
    .map((item: any) => Number(item.fileId))
    .filter((id: number) => id > 0 && id < 100))]
    .sort((a, b) => a - b);
  const characters: any[] = [];
  for (const role of raw.roles || []) {
    const portraits = [];
    for (const item of role.portraits || []) {
      const bundle = `Character/icon_${item.resource}_0`;
      if (!resources.exists(bundle)) continue;
      portraits.push({ phase: 'p' + portraits.length, label: item.label || '角色头像', bundle: resources.md5Of(bundle) });
    }
    const poses = [];
    for (const pose of role.poses || []) {
      if (!resources.exists(pose.bundle)) continue;
      poses.push({ stem: pose.stem, label: pose.label, resource: pose.resource, bundle: resources.md5Of(pose.bundle) });
    }
    const motions = [];
    for (const motion of role.motions || []) {
      if (!resources.exists(motion.bundle)) continue;
      motions.push({ stem: motion.stem, label: motion.label, resource: motion.resource, bundle: resources.md5Of(motion.bundle) });
    }
    const voices = [];
    for (const resource of role.resources || []) {
      for (const fileId of voiceIds) {
        const bundle = `Voice/ch_${resource}_General_Basic_${resource}_${String(fileId).padStart(3, '0')}`;
        if (!resources.exists(bundle)) continue;
        voices.push({
          resource, fileId, bundle: resources.md5Of(bundle),
          label: titlesById.get(fileId) || `角色语音 ${fileId}`
        });
      }
    }
    const stories = [];
    const seen = new Set<string>();
    for (const story of role.stories || []) {
      if (seen.has(String(story.id))) continue;
      seen.add(String(story.id));
      const bundle = `ScenarioChapter/${story.scenarioName}.book`;
      if (!resources.exists(bundle)) continue;
      stories.push({ ...story, bundle: resources.md5Of(bundle) });
    }
    characters.push({
      id: String(role.id), name: role.name, nameAliases: role.nameAliases || [role.name],
      rarityId: role.rarityId ?? null, rarityLabel: role.rarityLabel || '',
      resources: role.resources || [], iconAsset: portraits[0]?.bundle || null,
      portraits, poses, motions, voices, stories
    });
  }
  if (!characters.length) throw new Error('资源目录中没有可识别的角色。');
  const catalog = { version: 2, game: 'monmusutdx', characters, voiceTitles };
  writeJson(path.join(root, 'metadata/catalog.json'), catalog);
  resources.save();
  return catalog;
}
