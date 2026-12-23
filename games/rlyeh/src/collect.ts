import path from 'node:path';
import fs from 'node:fs';
import { readCatalog } from './catalog.ts';
import { fetchAblist, resolveBundle, downloadBundles, runPython, readJson, writeJson } from './source.ts';
import { buildLibrary } from './extract.ts';

function safeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 100);
}

function addJob(jobs: Map<string, any>, job: any) {
  if (!job?.logical || jobs.has(job.logical)) return;
  jobs.set(job.logical, job);
}

function addMotionJobs(jobs: Map<string, any>, character: any) {
  for (const portrait of character.portraits || []) {
    if (!portrait.chLogical) continue;
    const model = portrait.motionModel || `ch_${character.id}_${portrait.skin ?? 0}`;
    addJob(jobs, { logical: portrait.chLogical, type: 'spine', outputDir: `spine/${model}`, name: model });
  }
}

function addStageJobs(jobs: Map<string, any>, character: any) {
  for (const model of character.stageModels || []) {
    if (!model.logical) continue;
    addJob(jobs, { logical: model.logical, type: 'spine', outputDir: `spine/${model.id}`, name: model.id });
  }
}

function addStoryDependencies(jobs: Map<string, any>, catalog: any, references: any) {
  for (const name of references?.stageModels || []) {
    const model = (catalog.stageModels || {})[name];
    if (model) addJob(jobs, { logical: model.logical, type: 'spine', outputDir: `spine/${model.id}`, name: model.id });
  }
  for (const logical of references?.voices || []) {
    const base = logical.split('/').pop() || 'voice';
    addJob(jobs, { logical, type: 'audio', output: `audio/voice/story/${safeName(base)}.m4a` });
  }
  for (const label of references?.backgrounds || []) {
    const item = (catalog.backgrounds || []).find((bg: any) => bg.label === label);
    if (item) addJob(jobs, { logical: item.logical, type: 'image', output: item.file });
  }
  for (const label of references?.cgs || []) {
    const item = (catalog.cgs || []).find((cg: any) => cg.label === label);
    if (item) addJob(jobs, { logical: item.logical, type: 'image', output: item.file });
  }
  for (const label of references?.bgm || []) {
    const item = (catalog.audio || []).find((audio: any) => audio.label === label && audio.group === 'BGM');
    if (item) addJob(jobs, { logical: item.logical, type: 'audio', output: item.file });
  }
  for (const label of references?.se || []) {
    const item = (catalog.audio || []).find((audio: any) => audio.label === label && audio.group === 'SE');
    if (item) addJob(jobs, { logical: item.logical, type: 'audio', output: item.file });
  }
}

async function collect(root: string, { roles, scope, fetchResource, onProgress = () => {} }: any) {
  const catalog = readCatalog(root);
  const version = { ds: catalog.ds || 'production', version: catalog.version || '' };
  if (!version.version) throw new Error('尚未生成目录，请先更新目录。');
  const ablist = await fetchAblist(root, fetchResource, version);
  const baseVersion = String(catalog.baseVersion || ablist.baseVersion || '1');
  const resolve = (logical: string) => resolveBundle(ablist, logical, version, baseVersion);
  const jobs = new Map<string, any>();
  const storyJobs = new Set<string>();
  const wantedScopes = () => scope === 'all' ? ['portraits', 'cg', 'motions', 'voices', 'stories'] : [scope];

  for (const roleId of roles) {
    const character = (catalog.characters || []).find((item: any) => item.id === roleId);
    if (!character) throw new Error(`角色未索引：${roleId}`);
    for (const currentScope of wantedScopes()) {
      if (currentScope === 'portraits') {
        if (character.iconLogical) addJob(jobs, { logical: character.iconLogical, type: 'image', output: character.iconFile });
        if (character.thumbLogical) addJob(jobs, { logical: character.thumbLogical, type: 'image', output: character.thumbFile });
        for (const portrait of character.portraits || []) {
          addJob(jobs, { logical: portrait.logical, type: 'spine', outputDir: `spine/${portrait.model}`, name: portrait.model });
        }
      } else if (currentScope === 'cg') {
        for (const cg of catalog.cgs || []) addJob(jobs, { logical: cg.logical, type: 'image', output: cg.file });
        addMotionJobs(jobs, character);
        addStageJobs(jobs, character);
      } else if (currentScope === 'motions') {
        addMotionJobs(jobs, character);
        addStageJobs(jobs, character);
      } else if (currentScope === 'voices') {
        for (const voice of character.voices || []) addJob(jobs, { logical: voice.logical, type: 'audio', output: voice.file });
      } else if (currentScope === 'stories') {
        for (const storyId of character.storyIds || []) {
          const story = (catalog.stories || []).find((item: any) => item.id === storyId);
          if (!story) continue;
          storyJobs.add(story.id);
          addJob(jobs, { logical: story.logical, type: 'story', output: story.file, meta: story });
        }
      }
    }
  }

  const processed = new Set<string>();
  const errors: any[] = [];
  const voiceFiles = new Map<string, string>();
  let saved = 0;
  let checked = 0;
  let failed = 0;
  let targets = 0;
  const totalTargets = jobs.size;
  onProgress({ phase: 'download', message: '准备下载资源…', targets: totalTargets, checked: 0, saved: 0, failed: 0 });

  for (let pass = 0; pass < 3; pass += 1) {
    const pending = [...jobs.values()].filter(job => !processed.has(job.logical));
    if (!pending.length) break;
    const bundles = pending.map(job => ({ logical: job.logical, entry: resolve(job.logical) }));
    const missing = bundles.filter(item => !item.entry);
    for (const item of missing) {
      errors.push({ logical: item.logical, error: '资源清单中不存在' });
      failed += 1;
    }
    const available = bundles.filter(item => item.entry);
    targets = Math.max(targets, jobs.size);
    const files = await downloadBundles(root, fetchResource, available, state => {
      onProgress({
        phase: 'download', message: '下载资源…', targets: Math.max(targets, state.total),
        checked: Math.min(totalTargets, checked + state.done), saved: saved + state.saved, failed: failed + state.failed
      });
    });
    const items: any[] = [];
    const itemJobs: any[] = [];
    for (const job of pending) {
      if (!resolve(job.logical)) { processed.add(job.logical); continue; }
      const source = files.get(job.logical);
      if (!source) { errors.push({ logical: job.logical, error: '下载失败' }); failed += 1; processed.add(job.logical); continue; }
      const item: any = { type: job.type, source };
      if (job.type === 'image') { item.output = job.output; }
      else if (job.type === 'spine') { item.outputDir = job.outputDir; item.name = job.name; }
      else if (job.type === 'audio') { item.output = job.output; }
      else if (job.type === 'story') { item.output = job.output; item.meta = job.meta; item.speakerMap = catalog.speakerMap || {}; item.stageModels = catalog.stageModels || {}; }
      items.push(item);
      itemJobs.push(job);
    }
    if (!items.length) continue;
    onProgress({ phase: 'extract', message: '解析并保存资源…', targets: Math.max(targets, totalTargets), checked: checked, saved, failed });
    const result = await runPython(root, 'extract', { root, items });
    const outputs = Array.isArray(result?.items) ? result.items : [];
    for (let index = 0; index < itemJobs.length; index += 1) {
      const job = itemJobs[index];
      const output = outputs[index];
      processed.add(job.logical);
      checked += 1;
      if (output?.file) {
        saved += 1;
        if (job.type === 'audio') voiceFiles.set(job.logical, output.file);
      }
      if (job.type === 'story' && output?.references) {
        addStoryDependencies(jobs, catalog, output.references);
      }
    }
    onProgress({ phase: 'extract', message: '解析并保存资源…', targets: Math.max(targets, totalTargets), checked, saved, failed });
  }

  // Patch story voiceFile fields now that all voice bundles are extracted.
  for (const storyId of storyJobs) {
    const story = (catalog.stories || []).find((item: any) => item.id === storyId);
    if (!story) continue;
    const file = path.join(root, 'library', story.file);
    if (!fs.existsSync(file)) continue;
    const data = readJson(file, null);
    if (!data?.steps) continue;
    let changed = false;
    for (const step of data.steps) {
      if (step.voice && voiceFiles.has(step.voice)) {
        step.voiceFile = voiceFiles.get(step.voice);
        changed = true;
      }
    }
    if (changed) writeJson(file, data);
  }

  const library = buildLibrary(root, catalog);
  onProgress({ phase: 'done', message: '完成', targets: Math.max(targets, totalTargets), checked, saved, failed, errors: errors.slice(0, 20) });
  return { stats: { targets: Math.max(targets, totalTargets), checked, saved, failed, stories: library.stories.filter((story: any) => story.downloaded).length }, errors };
}

export { collect };
