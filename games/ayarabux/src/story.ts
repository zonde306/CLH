import { formatTemplate, pad, readMasterTable, tableObjects } from './source.ts';

export interface StageSlot {
  charaId: number;
  resourceId: string;
  face: number;
  position: number;
  layer: number;
  order: number;
}

export interface StoryStep {
  kind: 'dialogue' | 'narration';
  speaker: string;
  text: string;
  voiceId: number;
  backgroundId: number;
  cgStill: number;
  cgScene: number;
  bgmId: number;
  seId: number;
  voiceFile?: string;
  backgroundFile?: string;
  cgFile?: string;
  bgmFile?: string;
  seFile?: string;
  movieFile?: string;
  stage?: StageSlot[];
}

export interface SoundRef { key: string; clip: string; }

export interface SoundResolver {
  voice(id: number): SoundRef | null;
  bgm(id: number): SoundRef | null;
  se(id: number): SoundRef | null;
}

function toMap(rows: any[][], keyField: string) {
  const map = new Map<string, any>();
  for (const row of tableObjects(rows)) map.set(String(row[keyField]), row);
  return map;
}

export function buildSoundResolver(root: string, manifest: { byName: Map<string, number> }): SoundResolver {
  const table13 = toMap(readMasterTable(root, 13), 'soundSeId');
  const table14 = toMap(readMasterTable(root, 14), 'soundBgmId');
  const table15 = toMap(readMasterTable(root, 15), 'soundVoiceId');
  const table252 = toMap(readMasterTable(root, 252), 'bgmFormatId');
  const table253 = toMap(readMasterTable(root, 253), 'seFormatId');
  const table254 = toMap(readMasterTable(root, 254), 'voiceFormatId');
  const exists = (key: string) => manifest.byName.has(key);

  const resolve = (kind: 'bgm' | 'se' | 'voice', row: any, formats: Map<string, any>): SoundRef | null => {
    if (!row) return null;
    const format = formats.get(String(row.formatId));
    if (!format) return null;
    const args = [row.argument1, row.argument2];
    const dir = formatTemplate(String(format.directoryPath || ''), args);
    const bundle = formatTemplate(String(format.assetBundleName || ''), args);
    const clip = formatTemplate(String(format.assetDataName || ''), args);
    const key = bundle ? `sound/${kind}/${dir}/${bundle}.assetbundle` : `sound/${kind}/${dir}.assetbundle`;
    return exists(key) ? { key, clip } : null;
  };

  return {
    voice: id => resolve('voice', table15.get(String(id)), table254),
    bgm: id => resolve('bgm', table14.get(String(id)), table252),
    se: id => resolve('se', table13.get(String(id)), table253)
  };
}

export function evscKey(adventureId: number) {
  return `adventure/eventdata/eventdata${pad(adventureId, 7)}.evsc.assetbundle`;
}

export function strdKey(adventureId: number) {
  return `adventure/adv_str_data/adv_str_${pad(adventureId, 7)}.strd.assetbundle`;
}

export function bgKey(bgId: number) { return `adventure/advbg/advbg${pad(bgId, 4)}.assetbundle`; }
export function stillKey(stillId: number, scene: number) {
  return `adventure/advstill/advstill${pad(stillId, 4)}/still${pad(stillId, 4)}_scene${pad(scene, 2)}.assetbundle`;
}

export function normalizeText(text: string) {
  return String(text || '')
    .replace(/<name>\s*<\/name>/g, 'ご主人')
    .replace(/\$n/g, '\n')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function readU32(buffer: Buffer, offset: number) { return buffer.readUInt32LE(offset); }

export function parseEvsc(buffer: Buffer) {
  if (buffer.length < 44 || buffer.subarray(0, 8).toString('latin1') !== 'EVSC4.00') throw new Error('EVSC 格式无效。');
  const tokenCount = readU32(buffer, 12);
  const stringTop = readU32(buffer, 16);
  const stringSize = readU32(buffer, 20);
  if (44 + tokenCount * 8 > buffer.length || stringTop + stringSize > buffer.length) throw new Error('EVSC 头信息无效。');
  const stringTable = buffer.subarray(stringTop, stringTop + stringSize);
  const readString = (offset: number) => {
    if (!Number.isFinite(offset) || offset < 0 || offset >= stringTable.length) return '';
    let end = stringTable.indexOf(0, offset);
    if (end < 0) end = stringTable.length;
    return stringTable.subarray(offset, end).toString('utf8');
  };

  const commands: Array<{ op: number; argc: number; args: Array<{ tag: number; value: number }> }> = [];
  let i = 0;
  while (i < tokenCount) {
    const tag = readU32(buffer, 44 + i * 8);
    const value = readU32(buffer, 44 + i * 8 + 4);
    if (tag === 0xffffff00) {
      const op = value & 0xff;
      const argc = (value >>> 16) & 0xff;
      const args: Array<{ tag: number; value: number }> = [];
      for (let k = 0; k < argc && i + 1 + k < tokenCount; k++) {
        args.push({
          tag: readU32(buffer, 44 + (i + 1 + k) * 8),
          value: readU32(buffer, 44 + (i + 1 + k) * 8 + 4)
        });
      }
      commands.push({ op, argc, args });
      i += 1 + argc;
    } else {
      i++;
    }
  }

  const steps: StoryStep[] = [];
  const voiceIds = new Set<number>();
  const bgIds = new Set<number>();
  const bgmIds = new Set<number>();
  const seIds = new Set<number>();
  const cgRefs = new Map<string, { still: number; scene: number }>();
  const movieRefs = new Map<string, { resourceId: string; scene: number; file: string }>();
  let pendingMovieFile = '';
  const use = (id: number) => (id && id !== 0 ? id : 0);

  let backgroundId = 0;
  let bgmId = 0;
  let cgStill = 0;
  let cgScene = 0;
  let pendingSe = 0;
  const stage = new Map<number, StageSlot>();
  let stageOrder = 0;
  const faceNumber = (code: number) => {
    const n = code > 100 ? code - 94 : code;
    return n >= 1 && n <= 10 ? n : 1;
  };
  const stageSnapshot = () => [...stage.values()]
    .sort((left, right) => (left.layer - right.layer) || (left.order - right.order))
    .map(slot => ({ ...slot }));

  for (const command of commands) {
    const a = command.args.map(arg => arg.value);
    if (command.op === 36 && a.length >= 6) {
      const charaId = Number(a[0]) || 0;
      const existing = stage.get(charaId);
      if (!existing) stageOrder++;
      stage.set(charaId, {
        charaId,
        resourceId: pad(Number(a[1]) || 0, 4),
        face: faceNumber(Number(a[2]) || 0),
        position: Number(a[3]) || 0,
        layer: Number(a[5]) || 1,
        order: existing?.order ?? stageOrder
      });
    } else if ((command.op === 35 || command.op === 41) && a.length >= 1) {
      stage.delete(Number(a[0]) || 0);
    } else if (command.op === 54 && a.length >= 1) backgroundId = Number(a[0]) || 0;
    else if (command.op === 72 && a.length >= 3) {
      cgStill = Number(a[1]) || 0;
      cgScene = Number(a[2]) || 0;
      if (cgStill) cgRefs.set(`${cgStill}:${cgScene}`, { still: cgStill, scene: cgScene });
    } else if (command.op === 71) { cgStill = 0; cgScene = 0; }
    else if (command.op === 59 && a.length >= 2) {
      const resourceId = pad(Number(a[0]) || 0, 4);
      const scene = Number(a[1]) || 0;
      if (scene) {
        const file = `motion/${resourceId}_scene${pad(scene, 2)}.mp4`;
        pendingMovieFile = file;
        movieRefs.set(file, { resourceId, scene, file });
      }
    } else if (command.op === 53 && a.length >= 1) bgmId = Number(a[0]) || 0;
    else if (command.op === 52) bgmId = 0;
    else if (command.op === 51 && a.length >= 1) pendingSe = Number(a[0]) || 0;
    else if (command.op === 31 && a.length >= 5) {
      const speaker = readString(Number(a[0]) || 0).trim();
      const rawText = readString(Number(a[1]) || 0);
      const text = normalizeText(rawText);
      if (!text) continue;
      const voiceId = Number(a[4]) || 0;
      const step: StoryStep = {
        kind: speaker ? 'dialogue' : 'narration',
        speaker,
        text,
        voiceId,
        backgroundId,
        cgStill,
        cgScene,
        bgmId,
        seId: pendingSe,
        movieFile: pendingMovieFile || undefined,
        stage: stageSnapshot()
      };
      pendingMovieFile = '';
      if (voiceId) voiceIds.add(voiceId);
      if (backgroundId) bgIds.add(backgroundId);
      if (bgmId) bgmIds.add(bgmId);
      if (pendingSe) seIds.add(pendingSe);
      if (cgStill) cgRefs.set(`${cgStill}:${cgScene}`, { still: cgStill, scene: cgScene });
      const useSe = use(pendingSe);
      if (useSe) { /* already collected */ }
      pendingSe = 0;
      steps.push(step);
    }
  }

  return {
    steps,
    deps: {
      voiceIds: [...voiceIds],
      bgIds: [...bgIds],
      bgmIds: [...bgmIds],
      seIds: [...seIds],
      cgRefs: [...cgRefs.values()],
      movies: [...movieRefs.values()]
    }
  };
}
