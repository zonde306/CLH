export type TableRow = Record<string, string>;

/** Codenexia 自定义 * 分隔表：第 4 行（下标 3）为字段名，第 5 行中文注释，第 6 行起为数据。 */
export function parseGameTable(text: string): TableRow[] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  if (lines.length < 6 || !lines[3]) return [];
  const headers = lines[3].split('*').map(s => s.trim());
  const rows: TableRow[] = [];
  for (let i = 5; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cells = line.split('*');
    if (cells.length < headers.length) continue;
    const row: TableRow = {};
    for (let j = 0; j < headers.length; j++) row[headers[j]] = (cells[j] ?? '').trim();
    rows.push(row);
  }
  return rows;
}

export function readCsvText(text: string): TableRow[] {
  // 同时兼容标准逗号 CSV（若未来表格式变化）与 * 分隔表
  if (text.includes('*') && (text.split(/\r?\n/)[3] || '').includes('*')) return parseGameTable(text);
  return parseCommaCsv(text);
}

export function parseCommaCsv(text: string): TableRow[] {
  const rows: string[][] = [];
  let cur: string[] = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { cur.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      cur.push(cell); cell = '';
      if (cur.length > 1 || cur[0] !== '') rows.push(cur);
      cur = [];
    } else cell += ch;
  }
  if (cell !== '' || cur.length) { cur.push(cell); rows.push(cur); }
  if (!rows.length) return [];
  const hdr = rows[0];
  return rows.slice(1).map(r => Object.fromEntries(hdr.map((h, j) => [h, r[j] ?? ''])));
}
