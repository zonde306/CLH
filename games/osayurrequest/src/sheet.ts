// Pure TypeScript port of the game's framework.SheetUtils (.ss column format).

export type SheetRow = Record<string, string | number>;

class SheetRule {
  text: string;
  rule: RegExp;
  constructor(text: string, pattern: string) {
    this.text = text;
    this.rule = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  }
}

function parseRules(s: string): SheetRule[] | null {
  if (!s) return null;
  const width = Number(s[0]);
  if (!width || Number.isNaN(width)) return null;
  const rules: SheetRule[] = [];
  for (let i = 1; i + width * 2 <= s.length; i += width * 2) {
    rules.push(new SheetRule(s.substr(i, width), s.substr(i + width, width)));
  }
  rules.reverse();
  return rules.length ? rules : null;
}

export function splitDataSS(text: string): Record<string, string> {
  const parts = text.split('\f');
  const out: Record<string, string> = {};
  for (const part of parts) {
    const idx = part.indexOf('`');
    if (idx <= 0) continue;
    const name = part.substring(0, idx);
    if (name) out[name] = part;
  }
  return out;
}

/** Mirrors SheetUtils.parseSheetFast + parseRow used by the client. */
export function parseOneSheet(sheetText: string): SheetRow[] {
  const e = sheetText.split('\v');
  if (e.length < 5) return [];
  const head = e[0].split('`');
  const pkName = head[1];
  if (head[2] === 'json') {
    try {
      const j = JSON.parse(e[1]) as unknown;
      if (Array.isArray(j)) return j as SheetRow[];
      if (j && typeof j === 'object') return Object.values(j) as SheetRow[];
      return [];
    } catch { return []; }
  }
  const fields = (e[1] || '').split('`');
  const types = (e[2] || '').split('`');
  const rules = parseRules(String(e[3] || ''));
  const pkValues = (e[4] || '').split('`');
  const out: SheetRow[] = [];
  for (let r = 0; r < pkValues.length; r++) {
    const idx = r + 5;
    if (idx >= e.length) break;
    let line = e[idx];
    if (rules) for (const rule of rules) line = line.replace(rule.rule, rule.text);
    const cols = line.split('`');
    const row: SheetRow = {};
    for (let c = 0; c < fields.length; c++) {
      let val: string | number = cols[c] ?? '';
      if (types[c + 1] === '1') val = Number(val);
      row[fields[c]] = val;
    }
    const pkRaw = pkValues[r];
    row[pkName] = types[0] === '1' ? Number(pkRaw) : pkRaw;
    out.push(row);
  }
  return out;
}

export function parseDataSs(text: string, onlyTables?: Set<string>): Record<string, SheetRow[]> {
  const raw = splitDataSS(text);
  const result: Record<string, SheetRow[]> = {};
  for (const name of Object.keys(raw)) {
    if (onlyTables && !onlyTables.has(name)) continue;
    try { result[name] = parseOneSheet(raw[name]); } catch { result[name] = []; }
  }
  return result;
}
