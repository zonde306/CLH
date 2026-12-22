import { chapterParts, parseStoryAsset } from './source.ts';

export interface StageSlot {
  slot: number;
  code: string;
  face: string;
  position: number;
}

export interface StoryChoice {
  text: string;
  steps: StoryStep[];
}

export interface StoryStep {
  kind: 'narration' | 'dialogue' | 'choice';
  speaker?: string;
  text: string;
  background?: string;
  voice?: string;
  voiceFile?: string;
  stage?: StageSlot[];
  choices?: StoryChoice[];
}

const COMMAND = /^([A-Za-z][A-Za-z0-9_]*)\s*\((.*)\)\s*;?$/;
const DIALOGUE = /^([^\s「」『』]{1,24})[「『](.*)[」』]$/;
const CASE = /^case\s+(\d+)\s*:/;
const FACE_NAMES = ['default', 'default', 'smile', 'shy', 'ang', 'gag', 'option', 'option2', 'option3', 'option4', 'option5'];

function cleanText(value: string) {
  return String(value || '')
    .replace(/<R\s+[^>]*>(.*?)<\/R>/gi, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/%user_name/g, '主人公')
    .replace(/\\n/g, '\n')
    .replace(/[\t ]+$/gm, '')
    .trim();
}

function stripQuotes(value: string) {
  const match = /^\s*"([^"]*)"/.exec(value) || /^\s*'([^']*)'/.exec(value) || /^\s*([^,)\s]+)/.exec(value);
  return match ? match[1] : '';
}

function storyCode(args: string[]) {
  const base = String(args[1] || '').trim();
  const outfit = String(args[2] || '').trim();
  if (!/^\d{1,3}$/.test(base) || !/^[0-9a-z]{2}$/i.test(outfit)) return null;
  return `${base.padStart(3, '0')}${outfit.toLowerCase()}`;
}

function faceName(raw: string | undefined) {
  const index = Number.parseInt(String(raw || '1'), 10);
  if (!Number.isFinite(index) || index < 1) return 'default';
  return FACE_NAMES[index] || `option${index - 5}`;
}

function positionValue(raw: string | undefined) {
  const value = Number.parseInt(String(raw || '0').replace(/^\+/, ''), 10);
  return Number.isFinite(value) ? value : 0;
}

export function parseStory(text: string, assetName: string) {
  const parsed = parseStoryAsset(assetName);
  const id = parsed.id;
  let title = '';
  let chapter = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\/\/--?\s*タイトル[：:]\s*/.test(line)) title = line.replace(/^\/\/--?\s*タイトル[：:]\s*/, '').trim();
    else if (/^\/\/--?\s*章番号[：:]\s*/.test(line)) chapter = line.replace(/^\/\/--?\s*章番号[：:]\s*/, '').trim();
    else if (/親愛度ストーリー/.test(line)) {
      const match = /親愛度ストーリー[\s　]*(.+?)（sin_/.exec(line);
      chapter = '親愛度ストーリー';
      title = match ? match[1].trim() : title;
    } else if (!chapter) {
      const header = /メインストーリー[\s　]*([0-9]+章(?:[\s　]*[0-9]+話|アフター)(?:[\s　]*（[^）]*）)?)/.exec(line);
      if (header) chapter = header[1].replace(/\s+/g, ' ').trim();
    }
  }

  const lines = String(text || '').split(/\r?\n/).map(line => line.trim());
  const cast = new Set<string>();
  const speakerVotes: Record<string, Record<string, number>> = {};
  const backgrounds = new Set<string>();
  let background = '';
  let pendingVoice = '';
  let lastCode: string | null = null;
  let stage = new Map<number, StageSlot>();

  const cloneStage = () => new Map([...stage.entries()].map(([key, value]) => [key, { ...value }]));
  const snapshot = () => [...stage.values()].sort((a, b) => a.slot - b.slot).map(item => ({ ...item }));

  const vote = (code: string | null, speaker: string) => {
    if (!code) return;
    if (!speaker || /^[？?]+$/.test(speaker) || speaker.length > 16) return;
    speakerVotes[code] = speakerVotes[code] || {};
    speakerVotes[code][speaker] = (speakerVotes[code][speaker] || 0) + 1;
  };

  const contentStep = (target: StoryStep[], line: string) => {
    const cleaned = cleanText(line);
    if (!cleaned) return;
    const dialogue = DIALOGUE.exec(cleaned);
    const voice = pendingVoice;
    pendingVoice = '';
    const common: Partial<StoryStep> = {
      ...(background ? { background } : {}),
      ...(snapshot().length ? { stage: snapshot() } : {})
    };
    if (dialogue) {
      const speaker = cleanText(dialogue[1]);
      const body = cleanText(dialogue[2]);
      if (!body) return;
      vote(lastCode, speaker);
      target.push({
        kind: 'dialogue', speaker, text: body, ...(voice ? { voice } : {}), ...common
      });
    } else {
      target.push({ kind: 'narration', text: cleaned, ...(voice ? { voice } : {}), ...common });
    }
  };

  const applyCommand = (name: string, argsText: string, _target: StoryStep[]) => {
    if (name === 'Tati') {
      const args = argsText.split(',').map(value => value.trim());
      const code = storyCode(args);
      const slot = Number.parseInt(args[0], 10);
      if (code && Number.isFinite(slot) && slot > 0) {
        stage.set(slot, { slot, code, face: faceName(args[3]), position: positionValue(args[4]) });
        cast.add(code);
        lastCode = code;
      }
    } else if (name === 'ClrTati') {
      const args = argsText.split(',').map(value => value.trim());
      const slot = Number.parseInt(args[0], 10);
      if (Number.isFinite(slot) && slot > 0) stage.delete(slot);
      else stage.clear();
      if (!stage.size) lastCode = null;
    } else if (name === 'BGDraw') {
      const value = stripQuotes(argsText);
      if (value) background = value;
    } else if (name === 'Voice') {
      const value = stripQuotes(argsText);
      if (value) pendingVoice = value;
    }
  };

  let cursor = 0;

  const isStopLine = (line: string, stop: Set<string>) => {
    if (!line || line.startsWith('//')) return false;
    if (CASE.test(line) && stop.has('case')) return true;
    if (/^break\s*;?$/.test(line) && stop.has('break')) return true;
    if (line === '}' && stop.has('brace')) return true;
    return false;
  };

  const parseChoice = (linesList: string[], start: number): { step: StoryStep; next: number } => {
    let index = start;
    const selectLine = linesList[index] || '';
    let optionText = '';
    const oneLine = /^Select\s+\d+\s*,\s*\{(.*)\}\s*;?$/.exec(selectLine);
    if (oneLine) {
      optionText = oneLine[1];
      index += 1;
    } else {
      const brace = selectLine.indexOf('{');
      if (brace >= 0) optionText = selectLine.slice(brace + 1);
      index += 1;
      while (index < linesList.length && !/^\}\s*;?$/.test(linesList[index])) {
        optionText += `\n${linesList[index]}`;
        index += 1;
      }
      if (index < linesList.length) index += 1;
    }
    const options = optionText.split(',').map(value => cleanText(value)).filter(Boolean);

    while (index < linesList.length && !/^switch\b/.test(linesList[index])) index += 1;
    if (index < linesList.length) index += 1;
    while (index < linesList.length && linesList[index] !== '{') {
      if (linesList[index].endsWith('{')) { index += 1; break; }
      index += 1;
    }

    const baseStage = cloneStage();
    const cases = new Map<number, StoryStep[]>();
    let current: number | null = null;
    while (index < linesList.length) {
      const line = linesList[index];
      if (!line || line.startsWith('//')) { index += 1; continue; }
      if (line === '{') { index += 1; continue; }
      if (line === '}') { index += 1; break; }
      if (/^break\s*;?$/.test(line)) { index += 1; continue; }
      const caseMatch = CASE.exec(line);
      if (caseMatch) {
        current = Number(caseMatch[1]);
        cases.set(current, []);
        index += 1;
        stage = new Map();
        for (const [key, value] of baseStage) stage.set(key, { ...value });
        continue;
      }
      if (current === null) { index += 1; continue; }
      const result = parseStatements(linesList, index, new Set(['case', 'break', 'brace']));
      for (const step of result.steps) cases.get(current)!.push(step);
      if (result.stop === 'end' || result.next === index) { index = result.next; break; }
      index = result.next;
    }

    stage = new Map();
    for (const [key, value] of baseStage) stage.set(key, { ...value });
    pendingVoice = '';
    const choices: StoryChoice[] = options.map((textValue, caseIndex) => ({
      text: textValue,
      steps: cases.get(caseIndex) || []
    }));
    for (const [caseIndex, steps] of cases) {
      if (caseIndex >= options.length) choices.push({ text: `选项 ${caseIndex + 1}`, steps });
    }
    const step: StoryStep = {
      kind: 'choice',
      text: '',
      ...(background ? { background } : {}),
      ...(snapshot().length ? { stage: snapshot() } : {}),
      choices
    };
    return { step, next: index };
  };

  const parseStatements = (linesList: string[], start: number, stop: Set<string>): { steps: StoryStep[]; next: number; stop: string } => {
    const steps: StoryStep[] = [];
    let index = start;
    while (index < linesList.length) {
      const line = linesList[index];
      if (!line || line.startsWith('//') || /^InitializeSelectedItem\b/.test(line)) { index += 1; continue; }
      if (isStopLine(line, stop)) return { steps, next: index, stop: CASE.test(line) ? 'case' : /^break\b/.test(line) ? 'break' : 'brace' };
      if (line === '{' || line === '}') { index += 1; continue; }
      if (/^switch\b/.test(line)) { index += 1; continue; }
      if (/^Select\b/.test(line)) {
        const choice = parseChoice(linesList, index);
        steps.push(choice.step);
        index = choice.next;
        continue;
      }
      const command = COMMAND.exec(line);
      if (command) {
        applyCommand(command[1], command[2], steps);
        index += 1;
        continue;
      }
      contentStep(steps, line);
      index += 1;
    }
    return { steps, next: index, stop: 'end' };
  };

  let parsedResult = parseStatements(lines, cursor, new Set());
  let steps = parsedResult.steps;
  // The recursive parser returns on top-level `case`/`break` only inside choice
  // bodies, so any remaining lines are stray directives; skip them defensively.
  while (parsedResult.stop !== 'end' && parsedResult.next < lines.length) {
    cursor = parsedResult.next + 1;
    parsedResult = parseStatements(lines, cursor, new Set());
    steps = steps.concat(parsedResult.steps);
  }

  const collectBackgrounds = (items: StoryStep[]) => {
    for (const item of items) {
      if (item.background) backgrounds.add(item.background);
      if (item.choices) for (const choice of item.choices) collectBackgrounds(choice.steps);
    }
  };
  collectBackgrounds(steps);
  const countDialogue = (items: StoryStep[]): number => items.reduce((sum, item) =>
    sum + (item.kind === 'dialogue' ? 1 : 0) + (item.choices ? item.choices.reduce((inside, choice) => inside + countDialogue(choice.steps), 0) : 0), 0);

  const fullTitle = [chapter, title].filter(Boolean).join(' ') || id;
  const parts = chapterParts(chapter);
  return {
    format: 'imys-r-story',
    formatVersion: 2,
    id,
    asset: assetName,
    title: fullTitle,
    storyTitle: title,
    chapter,
    chapterNumber: parts.chapterNumber,
    episode: parts.episode,
    part: parsed.part,
    cast: [...cast],
    backgrounds: [...backgrounds],
    steps,
    dialogue: countDialogue(steps),
    speakerVotes
  };
}

export function storyVoiceIds(story: any): string[] {
  const ids = new Set<string>();
  const visit = (steps: any[]) => {
    for (const step of steps || []) {
      if (step?.voice) ids.add(String(step.voice));
      if (step?.choices) for (const choice of step.choices) visit(choice?.steps || []);
    }
  };
  visit(story?.steps || []);
  return [...ids];
}

export function storyBackgroundIds(story: any): string[] {
  const ids = new Set<string>();
  const visit = (steps: any[]) => {
    for (const step of steps || []) {
      if (step?.background) ids.add(String(step.background));
      if (step?.choices) for (const choice of step.choices) visit(choice?.steps || []);
    }
  };
  visit(story?.steps || []);
  if (Array.isArray(story?.backgrounds)) for (const id of story.backgrounds) ids.add(String(id));
  return [...ids];
}

export function storyStageCodes(story: any): string[] {
  const codes = new Set<string>();
  const visit = (steps: any[]) => {
    for (const step of steps || []) {
      for (const slot of step?.stage || []) if (slot?.code) codes.add(String(slot.code));
      if (step?.choices) for (const choice of step.choices) visit(choice?.steps || []);
    }
  };
  visit(story?.steps || []);
  return [...codes];
}

export function storyVoiceEntries(story: any): { voice: string; speaker?: string; file: string }[] {
  const entries: { voice: string; speaker?: string; file: string }[] = [];
  const visit = (steps: any[]) => {
    for (const step of steps || []) {
      if (step?.voice && step?.voiceFile) entries.push({ voice: String(step.voice), ...(step.speaker ? { speaker: String(step.speaker) } : {}), file: String(step.voiceFile) });
      if (step?.choices) for (const choice of step.choices) visit(choice?.steps || []);
    }
  };
  visit(story?.steps || []);
  return entries;
}
