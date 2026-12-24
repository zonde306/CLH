export interface StoryContext {
  id: string;
  title: string;
  role: string;
  kind: string;
  category: string;
  chapter: string;
  bgFile: (token: string) => string | null;
  cgFile: (token: string) => string | null;
  stand: (token: string) => { baseFile: string; faceFile: string; layout: any; baseWidth?: number; baseHeight?: number } | null;
  musicFile: (token: string) => string | null;
  soundFile: (token: string) => string | null;
  voiceFile: (clip: string) => string | null;
}

function normalizePosition(value: any) {
  const text = String(value || 'Center').toLowerCase();
  if (text === 'left' || text === 'right' || text === 'center') return text;
  return text || 'center';
}

function normalizeZ(value: any) {
  const text = String(value || 'Middle').toLowerCase();
  if (text === 'front' || text === 'back' || text === 'middle') return text;
  return 'middle';
}

export function buildStoryDoc(script: any, context: StoryContext) {
  const methods: any[] = Array.isArray(script?.Methods) ? script.Methods : [];
  const lines: any[] = [];
  const cast = new Set<string>();
  const stands = new Map<string, any>();
  let bgFile: string | null = null;
  let cgFile: string | null = null;
  let bgmFile: string | null = null;
  let speaker = '';
  let messageType = '';
  let pendingVoiceId: string | null = null;
  const pendingSounds: string[] = [];
  let voiceUsed = 0;

  const emitLine = (text: string) => {
    const voiceFile = pendingVoiceId ? context.voiceFile(pendingVoiceId) : null;
    const ordered = ['left', 'center', 'right']
      .map(position => stands.get(position))
      .filter(Boolean)
      .concat([...stands.entries()].filter(([position]) => !['left', 'center', 'right'].includes(position)).map(([, item]) => item));
    lines.push({
      name: speaker,
      type: messageType,
      text,
      voiceId: pendingVoiceId,
      voiceFile,
      bgFile,
      cgFile,
      bgmFile,
      stands: ordered.map(item => ({ ...item, layout: item.layout ? { ...item.layout } : null })),
      sounds: pendingSounds.splice(0)
    });
    if (voiceFile) voiceUsed++;
    pendingVoiceId = null;
  };

  for (const method of methods) {
    if (!method || typeof method !== 'object') continue;
    const kind = String(method.Method || '');
    if (kind === 'ShowMessageWindow') {
      speaker = String(method.Name || '').trim();
      messageType = String(method.Type || '').trim();
      pendingVoiceId = null;
      if (speaker) cast.add(speaker);
      const name2 = String(method.Name2 || '').trim();
      if (name2) cast.add(name2);
    } else if (kind === 'HideMessageWindow') {
      speaker = '';
      messageType = '';
    } else if (kind === 'VOICE' || kind === 'PlayVoice') {
      const clip = String(method.Voice || '').trim();
      if (clip) pendingVoiceId = clip;
    } else if (kind === 'ShowMessage') {
      emitLine(String(method.Message ?? ''));
    } else if (kind === 'ShowBackground') {
      bgFile = context.bgFile(String(method.BackImage || ''));
    } else if (kind === 'HideBackground') {
      bgFile = null;
    } else if (kind === 'ShowDoubleBackgroundOffset') {
      const token = String(method.LBackImage || method.RBackImage || method.BackImage || '');
      if (token) bgFile = context.bgFile(token);
    } else if (kind === 'ShowEventCg') {
      const token = String(method.EventImage || '');
      if (token) cgFile = context.cgFile(token);
    } else if (kind === 'HideEventCg') {
      cgFile = null;
    } else if (kind === 'ShowStand' || kind === 'ShowStandAndSit') {
      const token = String(method.StandImage || '');
      const resolved = context.stand(token);
      if (resolved) {
        const position = normalizePosition(method.Position);
        const group = String(method.GroupId || '').trim();
        if (group) cast.add(group);
        stands.set(position, {
          position,
          token,
          z: normalizeZ(method.Z),
          name: group,
          baseFile: resolved.baseFile,
          faceFile: resolved.faceFile,
          layout: resolved.layout,
          baseWidth: resolved.baseWidth,
          baseHeight: resolved.baseHeight
        });
      }
    } else if (kind === 'HideStand') {
      const position = normalizePosition(method.Position);
      if (position === 'all' || position === '') stands.clear();
      else stands.delete(position);
    } else if (kind === 'MoveStand') {
      const from = normalizePosition(method.PositionFrom);
      const to = normalizePosition(method.PositionTo);
      if (stands.has(from)) {
        const item = stands.get(from);
        stands.delete(from);
        item.position = to;
        stands.set(to, item);
      }
    } else if (kind === 'PlayMusic') {
      const token = String(method.Music || '');
      if (token) bgmFile = context.musicFile(token) || bgmFile;
    } else if (kind === 'StopMusic') {
      bgmFile = null;
    } else if (kind === 'PlaySound' || kind === 'PlayLoopSound') {
      const token = String(method.Sound || '');
      const file = token ? context.soundFile(token) : null;
      if (file) pendingSounds.push(file);
    }
  }
  return {
    format: 'escalationheroines-story', formatVersion: 1,
    id: context.id, title: context.title, storyTitle: context.title,
    role: context.role, character: context.role,
    kind: context.kind, category: context.category, chapter: context.chapter,
    dialogue: lines.length, voiceTotal: voiceUsed, voiceUsed,
    cast: [...cast].sort((a, b) => a.localeCompare(b, 'ja')),
    lines
  };
}
