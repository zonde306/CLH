import { createHash } from 'node:crypto';

export function plainText(value: unknown) {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/\\n/g, '\n')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .trim();
}
function scalar(value: any): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return scalar(value.value ?? value.name ?? '');
  return value == null ? '' : String(value);
}
function pathOf(data: any) {
  if (!data || typeof data !== 'object') return { name: '', label: '' };
  return { name: scalar(data.name), label: scalar(data.value) };
}
export function commandsOf(line: any): { type: string; data: any; condition?: string }[] {
  if (!line) return [];
  if (line.kind === 'text') return (line.commands || []).map((c: any) => ({ type: String(c.type || '').split('.').pop(), data: c.data || {}, ...(c.condition ? { condition: String(c.condition) } : {}) }));
  if (line.kind === 'command') return [{ type: String(line.type || '').split('.').pop(), data: line.data || {}, ...(line.condition ? { condition: String(line.condition) } : {}) }];
  return [];
}
export function scriptNamesFromLines(lines: any[]) {
  const result = new Set<string>();
  for (const line of lines || []) {
    for (const cmd of commandsOf(line)) {
      if (cmd.type === 'Goto' || cmd.type === 'Gosub') {
        const name = pathOf(cmd.data?.Path).name; if (name) result.add(name);
      } else if (cmd.type === 'AddChoice') {
        const goto = pathOf(cmd.data?.GotoPath).name, gosub = pathOf(cmd.data?.GosubPath).name;
        if (goto) result.add(goto); if (gosub) result.add(gosub);
      }
    }
  }
  return [...result];
}
export function scriptAssetId(catalog: any, name: string) {
  const direct = catalog.scripts?.[name];
  if (direct && catalog.assets?.[direct]) return direct;
  const fallback = `Assets/Naninovel/Scripts/${name}.nani`;
  return catalog.assets?.[fallback]?.id || null;
}
function resolveKey(catalog: any, keys: string[]) {
  for (const key of keys) {
    const id = catalog.aliases?.[key];
    if (id && catalog.assets?.[id]) return id;
  }
  return null;
}
function resolveAudio(catalog: any, path: string) {
  const base = path.replace(/\.(?:ogg|mp3|wav|m4a)$/i, '');
  return resolveKey(catalog, [`Naninovel/Audio/${path}`, `Naninovel/Audio/${base}`, `Naninovel/Audio/Sfx/${base}`, `Naninovel/Audio/BGM/${base}`]);
}
function resolveBackground(catalog: any, name: string) {
  return resolveKey(catalog, [
    `Naninovel/Backgrounds/MainBackground/${name}`,
    `Naninovel/Backgrounds/Still/${name}`,
    `Naninovel/Backgrounds/HScene/${name}`,
    `Naninovel/Backgrounds/${name}`,
  ]);
}
function resolveVoice(catalog: any, path: string) {
  const base = path.replace(/\.(?:ogg|mp3|wav|m4a)$/i, '');
  return resolveKey(catalog, [`Naninovel/Voice/${path}`, `Naninovel/Voice/${base}`]);
}
const IGNORED = new Set([
  'Wait', 'WaitForInput', 'AppendLineBreak', 'ModifyCamera', 'Spawn', 'DestroySpawned', 'ResetState', 'Stop',
  'ModifyBackground', 'ModifyCharacter', 'PrintText', 'HideUI', 'ShowUI', 'HidePrinter', 'ShowPrinter',
  'SpawnBlur', 'SpawnShake', 'PlayMovie', 'ShowActors', 'HideActors',
]);

function buildScript(_name: string, lines: any[], catalog: any, knownScripts: Set<string>, _roleId: string | null, roleAsset: string | null) {
  const resources = new Set<string>(), unsupported = new Set<string>(), unresolved = new Set<string>(), steps: any[] = [];
  const addAsset = (id: string | null, fallback: string) => {
    if (id) resources.add(id); else unresolved.add(fallback);
    return id;
  };
  const events: any[] = [];
  for (const line of lines || []) {
    if (line.kind === 'label') events.push({ kind: 'label', name: String(line.label ?? '') });
    else for (const cmd of commandsOf(line)) events.push({ kind: 'command', ...cmd });
  }
  let pendingVoice: string | null = null;
  const actorAsset = (actor: string) => catalog.actorAssets?.[actor] || (roleAsset && !catalog.actorAssets?.[actor] && actor !== 'Player' ? roleAsset : null);
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.kind === 'label') {
      if (event.name) steps.push({ op: 'label', name: event.name });
      continue;
    }
    const type = String(event.type || '').split('.').pop() || '', data = event.data || {};
    const emit = (step: any) => { if (event.condition) step.condition = event.condition; steps.push(step); };
    if (type === 'AddChoice') {
      const options = [];
      while (index < events.length && events[index].kind === 'command' && events[index].type === 'AddChoice') {
        const choice = events[index].data || {};
        const text = plainText(choice.ChoiceSummary ?? choice.Text ?? '');
        const goto = pathOf(choice.GotoPath), gosub = pathOf(choice.GosubPath);
        const option: any = { text: text || '选择' };
        if (events[index].condition) option.condition = events[index].condition;
        if (goto.name || goto.label) option.goto = { script: goto.name || undefined, label: goto.label || undefined };
        if (gosub.name || gosub.label) option.gosub = { script: gosub.name || undefined, label: gosub.label || undefined };
        options.push(option);
        index++;
      }
      index--;
      if (events[index + 1]?.kind === 'command' && events[index + 1].type === 'Stop') index++;
      if (options.length) steps.push({ op: 'choice', options });
      continue;
    }
    if (type === 'PrintText') {
      const text = plainText(data.Text ?? data.TextValue ?? '');
      if (!text) continue;
      const rawSpeaker = plainText(data.AuthorLabel || data.AuthorId || data.Speaker || '');
      const speaker = catalog.actorNames?.[rawSpeaker] || (rawSpeaker === 'Player' ? '主人公' : rawSpeaker);
      emit({ op: 'text', text, speaker, ...(pendingVoice ? { voice: pendingVoice } : {}) });
      pendingVoice = null;
      continue;
    }
    if (type === 'PlayVoice') {
      const path = scalar(data.VoicePath ?? data.Path ?? '');
      if (!path) continue;
      const id = resolveVoice(catalog, path);
      if (id) { resources.add(id); if (event.condition) emit({ op: 'voice', asset: id }); else pendingVoice = id; } else unresolved.add('voice:' + path);
      continue;
    }
    if (type === 'StopVoice') { pendingVoice = null; emit({ op: 'stopVoice' }); continue; }
    if (type === 'ModifyBackground') {
      const idName = scalar(data.Id ?? data.BackgroundId ?? '');
      if (idName && idName !== 'MainBackground' && idName !== 'HScene' && idName !== 'Still') continue;
      const bg = scalar(data.AppearanceAndTransition?.name || data.Appearance || data.BackgroundPath || '');
      if (!bg || /^(?:Fill|Void|Fade)/.test(bg)) continue;
      const id = resolveBackground(catalog, bg);
      emit({ op: 'bg', asset: addAsset(id, 'bg:' + bg) });
      continue;
    }
    if (type === 'ModifyCharacter') {
      const actor = scalar(data.IdAndAppearance?.name ?? data.Id ?? data.ActorId ?? '');
      const appearance = scalar(data.IdAndAppearance?.value ?? data.Appearance ?? '');
      if (!actor || actor === 'Player' || actor === 'Sprite') continue;
      // Empty appearance means "keep the current appearance" in Naninovel.
      if (!appearance) continue;
      const position = Array.isArray(data.ScenePosition) ? data.ScenePosition : [];
      const x = Number.isFinite(Number(position[0])) && position.length ? Number(position[0]) : 50;
      const y = Number.isFinite(Number(position[1])) && position.length > 1 ? Number(position[1]) : 0;
      const id = actorAsset(actor);
      if (id) resources.add(id);
      emit({ op: 'character', actor, ...(id ? { asset: id } : {}), x, y, ...(catalog.actors?.[actor] ? { roleId: catalog.actors[actor] } : {}) });
      continue;
    }
    if (type === 'HideAllCharacters' || type === 'HideAllActors') { emit({ op: 'clearActors' }); continue; }
    if (type === 'HideActors') {
      for (const actor of Array.isArray(data.ActorIds) ? data.ActorIds : []) emit({ op: 'hideActor', actor: scalar(actor) });
      continue;
    }
    if (type === 'ShowActors') {
      for (const actor of Array.isArray(data.ActorIds) ? data.ActorIds : []) {
        const id = actorAsset(scalar(actor));
        if (id) { resources.add(id); emit({ op: 'showActor', actor: scalar(actor), asset: id }); }
      }
      continue;
    }
    if (type === 'HidePrinter') { emit({ op: 'hidePrinter' }); continue; }
    if (type === 'ResetText') { emit({ op: 'resetText' }); continue; }
    if (type === 'PlayBgm') {
      const path = scalar(data.BgmPath || data.IntroBgmPath || '');
      if (!path) continue;
      const id = resolveAudio(catalog, path);
      emit({ op: 'bgm', asset: addAsset(id, 'bgm:' + path), loop: data.Loop !== 0 });
      continue;
    }
    if (type === 'StopBgm') { emit({ op: 'stopBgm' }); continue; }
    if (type === 'PlaySfx') {
      const path = scalar(data.SfxPath || '');
      if (!path) continue;
      const id = resolveAudio(catalog, path);
      emit({ op: 'sfx', asset: addAsset(id, 'sfx:' + path), loop: data.Loop !== 0 });
      continue;
    }
    if (type === 'StopSfx') { emit({ op: 'stopSfx' }); continue; }
    if (type === 'Goto' || type === 'Gosub') {
      const target = pathOf(data.Path);
      if (target.name && !knownScripts.has(target.name)) unresolved.add('script:' + target.name);
      emit({ op: type === 'Goto' ? 'goto' : 'gosub', ...(target.name ? { script: target.name } : {}), ...(target.label ? { label: target.label } : {}) });
      continue;
    }
    if (type === 'BeginIf') { emit({ op: 'if', expr: scalar(data.Expression ?? data.Condition ?? '') }); continue; }
    if (type === 'EndIf') { emit({ op: 'endif' }); continue; }
    if (type === 'SetCustomVariable') { emit({ op: 'setvar', expr: scalar(data.Expression ?? '') }); continue; }
    if (type === 'Return') { emit({ op: 'return' }); continue; }
    if (type.toLowerCase() === 'endadv') { emit({ op: 'end' }); continue; }
    if (IGNORED.has(type) || type === 'Stop') continue;
    if (type) unsupported.add(type);
  }
  if (pendingVoice) steps.push({ op: 'voice', asset: pendingVoice });
  return { steps, resources: [...resources], unsupported: [...unsupported], unresolved: [...unresolved] };
}

export function programFromScripts(scriptsLines: Record<string, any[]>, catalog: any, start: string, roleId: string | null = null) {
  const known = new Set(Object.keys(scriptsLines));
  const role = catalog.characters?.find((item: any) => item.id === roleId);
  const roleAsset = role?.portraitAssets?.[0]?.asset || role?.iconAsset || null;
  const scripts: Record<string, any[]> = {}, resources = new Set<string>(), unsupported = new Set<string>(), unresolved = new Set<string>();
  for (const [name, lines] of Object.entries(scriptsLines)) {
    const built = buildScript(name, lines || [], catalog, known, roleId, roleAsset);
    scripts[name] = built.steps;
    built.resources.forEach(id => resources.add(id));
    built.unsupported.forEach(v => unsupported.add(v));
    built.unresolved.forEach(v => unresolved.add(v));
  }
  const hash = createHash('sha256').update(JSON.stringify(scripts)).digest('hex').slice(0, 20);
  return { version: 1, revision: hash, width: 1280, height: 720, start, scripts,
    resources: [...resources], unsupported: [...unsupported], unresolved: [...unresolved] };
}
