// Peerless ADV (STELLAR IDOL PROJECT) script parser. Pure TypeScript: runs in
// both Node (seed precompile / asset indexing) and the browser viewer.

export interface ScriptToken {
  kind: 'tag' | 'text';
  raw?: string;
  name?: string;
  args?: string[];
  params?: Record<string, string>;
  text?: string;
}

export interface CompiledCmd {
  op: string;
  type?: string;
  name: string;
  method: string;
  params: Record<string, string>;
  args: string[];
  src?: string;
}

export interface CompiledStep {
  cmds: CompiledCmd[];
  say: {
    speaker: string;
    alias: string;
    name: string;
    text: string;
    html: string;
  } | null;
  wait: boolean;
  clearNext?: boolean;
}

export interface ParsedScript {
  setup: {
    chara: Record<string, { name: string; src: string; kind: 'l2d' | 'image' }>;
    bg: Record<string, { name: string; src: string; kind: 'image' }>;
    bgm: Record<string, { name: string; src: string }>;
    se: Record<string, { name: string; src: string }>;
    voiceByPart: Record<string, { src: string; name: string }>;
  };
  steps: CompiledStep[];
}

export function escapeHtml(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[ch]!);
}

/** Split a line into bracketed tag tokens and plain text tokens. */
const unquote = (s: string): string => {
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) return s.slice(1, -1);
  return s;
};

export function tokenizeLine(line: string): ScriptToken[] {
  const out: ScriptToken[] = [];
  const re = /\[((?:[^\]"'\n]|"[^"]*"|'[^']*')*)\]/g;
  let last = 0;
  for (;;) {
    const m = re.exec(line);
    if (!m) break;
    if (m.index > last) out.push({ kind: 'text', text: line.slice(last, m.index) });
    const inner = m[1];
    // Tokenize respecting quoted segments so name="A B" stays one token.
    const parts = inner.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    const name = unquote(parts.shift() || '');
    const args: string[] = [];
    const params: Record<string, string> = {};
    for (const p of parts) {
      const eq = p.indexOf('=');
      if (eq > 0) {
        params[p.slice(0, eq)] = unquote(p.slice(eq + 1));
      } else {
        args.push(unquote(p));
      }
    }
    out.push({ kind: 'tag', raw: m[0], name, args, params });
    last = re.lastIndex;
  }
  if (last < line.length) out.push({ kind: 'text', text: line.slice(last) });
  return out;
}

/** Clean ADV rich-text markup (`<size=..>`, `\n` escapes, inline delays). */
export function cleanTextFragments(rawText: string, ruby: { base: string; read: string } | null): { text: string; html: string } {
  let s = rawText.replace(/\\n/g, '\n');
  s = s.replace(/<size=[^>]*>/g, '').replace(/<\/size>/g, '')
    .replace(/<color=[^>]*>/g, '').replace(/<\/color>/g, '')
    .replace(/<\/?b>/g, '').replace(/<\/?i>/g, '');
  if (ruby && ruby.base && s.includes(ruby.base)) {
    const plain = s;
    const html = escapeHtml(plain).replace(escapeHtml(ruby.base), `<ruby>${escapeHtml(ruby.base)}<rt>${escapeHtml(ruby.read)}</rt></ruby>`);
    return { text: plain, html };
  }
  return { text: s, html: escapeHtml(s) };
}

export function compileScript(raw: string): ParsedScript {
  const setup: ParsedScript['setup'] = { chara: {}, bg: {}, bgm: {}, se: {}, voiceByPart: {} };
  const steps: CompiledStep[] = [];
  let section = '';
  let curSpeaker = '', curAlias = '';
  let pendingCmds: CompiledCmd[] = [];
  let textParts: Array<{ text: string; html: string }> = [];
  let ruby: { base: string; read: string } | null = null;

  const joinParts = () => {
    const text = textParts.map(p => p.text).join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
    const html = textParts.map(p => p.html).join('').trim();
    return { text, html };
  };
  const flush = (wait: boolean, clearNext = false) => {
    const { text, html } = joinParts();
    if (text || textParts.length) {
      if (text) {
        steps.push({
          cmds: pendingCmds,
          say: {
            speaker: curSpeaker, alias: curAlias,
            name: curAlias === '$PLAYER_NICKNAME' ? '主人公' : (curAlias || curSpeaker),
            text, html,
          },
          wait,
          ...(clearNext ? { clearNext: true } : {}),
        });
      } else if (pendingCmds.length) {
        steps.push({ cmds: pendingCmds, say: null, wait: false });
      }
      pendingCmds = [];
      textParts = [];
    } else if (pendingCmds.length) {
      steps.push({ cmds: pendingCmds, say: null, wait });
      pendingCmds = [];
    }
  };

  const lines = String(raw || '').split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].trim();
    if (!line) continue;
    if (line.startsWith('---')) {
      section = line.slice(3).split(':')[0].trim().toLowerCase();
      continue;
    }
    // `:skip` labels or comment lines are ignored.
    if (line.startsWith('#') || line.startsWith('//')) continue;
    const toks = tokenizeLine(line);
    for (let ti = 0; ti < toks.length; ti++) {
      const tok = toks[ti];
      if (tok.kind === 'text') {
        const rawT = tok.text || '';
        if (!rawT.trim()) continue;
        const cleaned = cleanTextFragments(rawT, ruby);
        ruby = null;
        if (cleaned.text) textParts.push(cleaned);
        continue;
      }
      const name = tok.name || '';
      const args = tok.args || [];
      const params = tok.params || {};

      if (section === 'setup' || name === 'load') {
        if (name === 'load') {
          const ltype = args[0] || '';
          const src = params.src || '';
          const nm = params.name || '';
          if (ltype === 'chara' || ltype === 'charaLive2D') {
            if (nm && src) setup.chara[nm] = { name: nm, src, kind: src.endsWith('.prefab') ? 'l2d' : 'image' };
          } else if (ltype === 'bg') {
            if (nm && src) setup.bg[nm] = { name: nm, src, kind: 'image' };
          } else if (ltype === 'bgm') {
            if (nm && src) setup.bgm[nm] = { name: nm, src };
          } else if (ltype === 'se') {
            if (nm && src) setup.se[nm] = { name: nm, src };
          } else if (ltype === 'voice') {
            const pkey = params.part || nm;
            if (src && pkey) setup.voiceByPart[pkey] = { src, name: params.name || '' };
          }
        }
        continue;
      }

      // Main section tags
      if (name === 'focus') {
        if (textParts.length) flush(false);
        curSpeaker = args.join(' ') || '';
        curAlias = params.alias || '';
        continue;
      }
      if (name === 'w') {
        // `[w]` may be immediately followed by `[c]` (`[w][c]`).
        const nextTok = toks[ti + 1];
        const hasC = nextTok && nextTok.kind === 'tag' && nextTok.name === 'c';
        if (hasC) ti++;
        flush(true, !!hasC);
        continue;
      }
      if (name === 'we') {
        flush(false);
        continue;
      }
      if (name === ':skip') continue;
      if (name === 'ruby') {
        ruby = { base: args[0] || '', read: args[1] || '' };
        continue;
      }
      if (name === 'delay') {
        const sec = parseFloat(args[0] || params.duration || '0') || 0;
        if (textParts.length) {
          // Inline delay inside a line: keep text flowing without emitting blocking step.
          continue;
        }
        pendingCmds.push({ op: 'delay', name: '', method: '', params: { ...params, sec: String(sec) }, args });
        continue;
      }

      const cmdName = name === 'unload' ? 'unload' : name;
      const targetType = name === 'unload' ? (args[0] || '') : '';
      const targetName = name === 'unload' ? (params.name || args[1] || '') : (args.join(' ') || params.name || '');
      const method = params.method || (cmdName === 'unload' ? 'unload' : '');

      // Resolve src from setup preload map for convenience of player.
      let src: string | undefined = params.src;
      if (!src) {
        if (cmdName === 'bg') src = setup.bg[targetName]?.src;
        else if (cmdName === 'chara') src = setup.chara[targetName]?.src;
        else if (cmdName === 'bgm') src = setup.bgm[targetName]?.src;
        else if (cmdName === 'se') src = setup.se[targetName]?.src;
        else if (cmdName === 'voice') src = setup.voiceByPart[params.part || '']?.src || setup.voiceByPart[targetName]?.src;
      }
      pendingCmds.push({
        op: cmdName, type: targetType || undefined, name: targetName, method,
        params, args, ...(src ? { src } : {}),
      });
    }
  }
  if (textParts.length || pendingCmds.length) flush(true);
  // Remove trailing empty/non-wait tail steps and cap non-wait chains (avoid endless cursor loops).
  return { setup, steps };
}

/** Collect all catalog asset keys referenced by a script's Setup section. */
export function extractScriptAssets(raw: string): {
  images: string[]; models: string[]; bgm: string[]; se: string[]; voices: string[]; voiceParts: Record<string, string>;
} {
  const parsed = compileScript(raw);
  const images = new Set<string>(), models = new Set<string>(), bgm = new Set<string>(), se = new Set<string>(), voices = new Set<string>();
  const voiceParts: Record<string, string> = {};
  for (const c of Object.values(parsed.setup.chara)) {
    if (c.kind === 'l2d') models.add(c.src); else images.add(c.src);
  }
  for (const b of Object.values(parsed.setup.bg)) images.add(b.src);
  for (const b of Object.values(parsed.setup.bgm)) bgm.add(b.src);
  for (const s of Object.values(parsed.setup.se)) se.add(s.src);
  for (const [part, v] of Object.entries(parsed.setup.voiceByPart)) {
    if (v.src) {
      voices.add(v.src);
      voiceParts[part] = v.src;
    }
  }
  return { images: [...images], models: [...models], bgm: [...bgm], se: [...se], voices: [...voices], voiceParts };
}
