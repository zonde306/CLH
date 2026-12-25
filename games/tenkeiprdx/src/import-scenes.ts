import fs from 'node:fs';
import path from 'node:path';
import { decodeSceneBin, sceneArrayFromBinOrJson } from './msgpack-lz4.ts';
import { compactScene } from './scene-codec.ts';
import { ensureStoryFiles, importSceneTuple, importedSceneIds, readJson } from './stories.ts';

/** Convert tenkeiprdx-collector exported scene_<sid>.json ({sceneId, lines:[...]}) to a compact tuple. */
export function collectorTimelineToCompact(j: any): any[] {
  const lines: any[] = Array.isArray(j?.lines) ? j.lines : [];
  const rawCmds = lines.map((ln, idx) => {
    const c: any[] = Array.from({ length: 33 }, () => null);
    c[0] = Number(ln?.i) || idx + 1;
    c[3] = ln?.bg || null;
    c[10] = ln?.speaker || null;
    c[12] = ln?.text || null;
    c[27] = ln?.bgm || null;
    c[29] = ln?.voice || null;
    c[30] = ln?.face == null ? null : Number(ln.face);
    if (Array.isArray(ln?.cast) && ln.cast.length) {
      const n = ln.cast.length;
      c[31] = ln.cast.map((id: any, k: number) => [
        Number(id) || 0, 0, n === 1 ? 3 : Math.round(1 + (4 * k) / (n - 1)), 0, 0, 0, false, null,
      ]);
    }
    return c;
  });
  return compactScene([String(j?.sceneId ?? ''), null, null, null, rawCmds, null, null]);
}

export function defaultImportDir(root: string): string {
  return path.join(root, 'import-scenes');
}

function ensureDefaultDir(root: string): string {
  const dir = defaultImportDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const readme = path.join(dir, 'README.txt');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(
      readme,
      [
        '天啟悖論（Tenkei Paradox）离线剧情剧本放置目录',
        '',
        '1. 将 tenkeiprdx-collector 导出的 scene_<编号>.bin（或 scene_<编号>.json、getDetails.bin）复制到本目录。',
        '2. 回到 CLH 本游戏「已下载」页点击「导入已抓剧本」，或调用 POST /games/tenkeiprdx/api/import-scenes。',
        '3. 也可以直接在导入弹窗/接口里传入 collector 导出目录的完整路径（如 F:\\...\\export\\story）。',
        '',
        '内置离线 master 已含 1,100+ 段完整主线/角色剧情，无需任何导入即可直接游玩。',
      ].join('\r\n'),
      'utf8',
    );
  }
  return dir;
}

function walkFiles(dir: string, out: string[], depth: number, maxFiles: number) {
  if (depth > 5 || out.length >= maxFiles) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const e of entries) {
    if (out.length >= maxFiles) break;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      walkFiles(full, out, depth + 1, maxFiles);
    } else if (e.isFile()) {
      const low = e.name.toLowerCase();
      if (/^scene_\d+.*\.(bin|json)$/i.test(e.name) || /^scene_\d+$/i.test(e.name) || /^getdetails.*\.bin$/i.test(low) || low.endsWith('.msgpack')) {
        out.push(full);
      }
    }
  }
}

export interface ImportScenesResult {
  dir: string;
  scannedFiles: number;
  imported: number;
  newImported: number;
  totalImported: number;
  playableStories: number;
  errors: string[];
  sids: string[];
}

/** Import scene_<id>.bin / .json files from a given file/dir path or from root/import-scenes/. */
export function importScenesFromInput(root: string, inputPath?: string, scanDefaultDir = false): ImportScenesResult {
  const before = importedSceneIds(root);
  const files: string[] = [];
  const dirPath = inputPath && String(inputPath).trim();
  if (dirPath) {
    const abs = path.resolve(dirPath);
    if (!fs.existsSync(abs)) throw new Error(`路径不存在: ${abs}`);
    const st = fs.statSync(abs);
    if (st.isFile()) {
      files.push(abs);
    } else if (st.isDirectory()) {
      walkFiles(abs, files, 0, 30000);
      if (!files.length) {
        // Try all .bin files shallowly (some exporters name them differently inside per-episode folders)
        const candidates: string[] = [];
        const stack: Array<{ d: string; depth: number }> = [{ d: abs, depth: 0 }];
        while (stack.length && candidates.length < 50000) {
          const cur = stack.pop()!;
          let ents: fs.Dirent[] = [];
          try {
            ents = fs.readdirSync(cur.d, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const e of ents) {
            const full = path.join(cur.d, e.name);
            if (e.isDirectory() && cur.depth < 5 && !e.name.startsWith('.')) stack.push({ d: full, depth: cur.depth + 1 });
            else if (e.isFile() && /\.(bin|msgpack|json)$/i.test(e.name)) candidates.push(full);
          }
        }
        files.push(...candidates);
      }
    }
  }
  if (scanDefaultDir || !files.length) {
    const ddir = ensureDefaultDir(root);
    if (scanDefaultDir) {
      walkFiles(ddir, files, 0, 30000);
    }
  }

  const errors: string[] = [];
  const seenSids = new Set<string>();
  const binSids = new Set<string>();
  for (const f of files) {
    try {
      const lowF = f.toLowerCase();
      if (lowF.endsWith('.har') || lowF.endsWith('.txt') || lowF.endsWith('.log')) continue; // handled by SAS URL scanner
      const buf = fs.readFileSync(f);
      if (lowF.endsWith('.json')) {
        const j = JSON.parse(buf.toString('utf8'));
        if (j && !Array.isArray(j) && Array.isArray(j.lines) && j.sceneId != null) {
          const cc = collectorTimelineToCompact(j);
          const cleanSid = String(cc[0] || '');
          if (cleanSid && binSids.has(cleanSid)) continue; // prefer .bin raw commands over lossy timeline json
          const res = importSceneTuple(root, cc, `timeline-json:${path.basename(f)}`);
          seenSids.add(res.sid);
          continue;
        }
      }
      const decoded = sceneArrayFromBinOrJson(buf, path.basename(f).toLowerCase());
      // decoded can be [scene] or array of scenes or array of [tag, payload]
      const scenes: any[] = [];
      const pushCandidate = (v: any) => {
        if (!Array.isArray(v)) return;
        if (Array.isArray(v[4])) scenes.push(v);
        else for (const sub of v) pushCandidate(sub);
      };
      pushCandidate(decoded);
      for (const sc of scenes) {
        try {
          const res = importSceneTuple(root, [sc], path.basename(f));
          seenSids.add(res.sid);
          if (!f.toLowerCase().endsWith('.json')) binSids.add(res.sid);
        } catch (err) {
          errors.push(`${path.basename(f)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!scenes.length) {
        errors.push(`${path.basename(f)}: 未解析到场景指令`);
      }
    } catch (err) {
      errors.push(`${path.basename(f)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sync = ensureStoryFiles(root, { force: true });
  const after = importedSceneIds(root);
  return {
    dir: dirPath ? path.resolve(dirPath) : defaultImportDir(root),
    scannedFiles: files.length,
    imported: seenSids.size,
    newImported: [...after].filter(s => !before.has(s)).length,
    totalImported: after.size,
    playableStories: sync.playable,
    errors: errors.slice(0, 15),
    sids: [...seenSids].slice(0, 40),
  };
}

const SCENE_SAS_RE = /production\/scenes\/(\d+)\.bin\?[-A-Za-z0-9%=&._~:+]+/g;

function collectCandidateBinFiles(inputPath?: string, scanDefaultDir = false, root?: string): string[] {
  const out: string[] = [];
  const addDir = (dir: string) => {
    const stack: Array<{ d: string; depth: number }> = [{ d: dir, depth: 0 }];
    while (stack.length && out.length < 50000) {
      const cur = stack.pop()!;
      let ents: fs.Dirent[] = [];
      try { ents = fs.readdirSync(cur.d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const full = path.join(cur.d, e.name);
        if (e.isDirectory() && cur.depth < 5 && !e.name.startsWith('.') && e.name !== 'node_modules') stack.push({ d: full, depth: cur.depth + 1 });
        else if (e.isFile() && /\.(bin|har|txt|log)$/i.test(e.name)) out.push(full);
      }
    }
  };
  const dirPath = inputPath && String(inputPath).trim();
  if (dirPath && fs.existsSync(dirPath)) {
    const abs = path.resolve(dirPath);
    if (fs.statSync(abs).isFile() && /\.(bin|har|txt|log)$/i.test(abs)) out.push(abs);
    else if (fs.statSync(abs).isDirectory()) addDir(abs);
  }
  if (scanDefaultDir && root) addDir(defaultImportDir(root));
  return out;
}

/**
 * Imports scene_<id>.bin/.json files plus embedded production/scenes/<id>.bin?SAS links
 * found inside getDetails.bin / episode detail binaries (downloaded directly from CDN).
 */
export async function importScenesWithUrls(
  root: string,
  inputPath: string | undefined,
  scanDefaultDir: boolean,
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<ImportScenesResult> {
  const base = importScenesFromInput(root, inputPath, scanDefaultDir);
  const sids = new Set<string>(base.sids);
  const imported = base.imported;
  let newImported = base.newImported;
  const errors = [...base.errors];
  const seenUrls = new Map<string, string>();

  for (const f of collectCandidateBinFiles(inputPath, scanDefaultDir, root)) {
    let text: string;
    try {
      text = fs.readFileSync(f).toString('latin1');
    } catch {
      continue;
    }
    if (!text.includes('production/scenes/')) continue;
    for (const m of text.matchAll(SCENE_SAS_RE)) {
      const url = `https://cdne-paripari-prod.tenkei-paradox.com/${m[0]}`;
      if (!seenUrls.has(m[1])) seenUrls.set(m[1], url);
    }
  }

  const before = importedSceneIds(root);
  const entries = [...seenUrls.entries()];
  const CONC = 4;
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(CONC, entries.length) }, async () => {
    while (cursor < entries.length) {
      const [sid, url] = entries[cursor++];
      try {
        const res = await fetchResource(url, { signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf[0] === 0x7b) continue; // JSON error payload
        const decoded = decodeSceneBin(buf);
        const candidates: any[] = [];
        const pushC = (v: any) => {
          if (!Array.isArray(v)) return;
          if (Array.isArray(v[4])) candidates.push(v);
          else for (const sub of v) pushC(sub);
        };
        pushC(decoded);
        for (const sc of candidates) {
          const resImp = importSceneTuple(root, [sc], `url:${sid}`);
          sids.add(resImp.sid);
        }
      } catch (err) {
        errors.push(`scene ${sid} 下载失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }));

  if (seenUrls.size) {
    ensureStoryFiles(root, { force: true });
    const after = importedSceneIds(root);
    newImported = [...after].filter(s => !before.has(s)).length;
  }

  const index = readJson<any>(path.join(root, 'library', 'index.json'), { stories: [] });
  const playableStories = (index?.stories || []).filter((s: any) => s.downloaded).length;
  return {
    ...base,
    imported: seenUrls.size ? sids.size : imported,
    newImported,
    totalImported: importedSceneIds(root).size,
    playableStories: playableStories || base.playableStories,
    errors: errors.slice(0, 15),
    sids: [...sids].slice(0, 40),
  };
}

/** Save browser-uploaded files into a staging dir and import from there. */
export async function importUploadedFiles(
  root: string,
  files: Array<{ name: string; data: string }>,
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<ImportScenesResult> {
  const stage = path.join(root, 'metadata', 'browser-import');
  fs.mkdirSync(stage, { recursive: true });
  let written = 0;
  for (const f of files.slice(0, 2000)) {
    const base = path.basename(String(f.name || '')).replace(/[^0-9A-Za-z_.-]/g, '_');
    if (!base || base === '.' || base === '..') continue;
    const buf = Buffer.from(String(f.data || ''), 'base64');
    if (!buf.length || buf.length > 32 * 1024 * 1024) continue;
    fs.writeFileSync(path.join(stage, base), buf);
    written++;
  }
  if (!written) throw new Error('没有可导入的有效文件（仅支持 .bin / .json 剧本文件，单文件 ≤32MB）。');
  return importScenesWithUrls(root, stage, false, fetchResource);
}

export function importStatus(root: string) {
  const ids = importedSceneIds(root);
  const index = readJson<any>(path.join(root, 'library', 'index.json'), { stats: {} });
  return { importedFiles: ids.size, stats: index?.stats || {}, dir: defaultImportDir(root) };
}
