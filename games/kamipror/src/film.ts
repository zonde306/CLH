/** Classic H film scenario.json compiler — pure module (no Node dependencies). */

import { STATIC_SCEN } from './ks.ts';

export interface FilmFrame {
  name: string;
  text: string;
  films: string[];       // CDN image URLs (multiple = film strip frames)
  fps: number;
  loop: boolean;
  voice: string | null;  // CDN mp3 URL
  bgm: string | null;    // CDN mp3 URL
  stayMs: number;
  transition: string | null;
}

export interface FilmManifest {
  version: 1;
  kind: 'film';
  dir6: string;
  frames: FilmFrame[];
}

export function parseScenarioJson(input: unknown): any[] {
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    if (Array.isArray(o.scene_data)) return o.scene_data;
    if (typeof o.scene_data === 'string') return parseScenarioJson(o.scene_data);
    if (Array.isArray(o.data)) return o.data;
  }
  const raw = String(input || '').replace(/^﻿/, '');
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('scenario.json 未找到 JSON 数组。');
  const slice = raw.slice(start, end + 1).replace(/,\s*([\]}])/g, '$1');
  const parsed = JSON.parse(slice);
  if (!Array.isArray(parsed)) throw new Error('scenario.json 不是数组格式。');
  return parsed;
}

function cleanWords(text: unknown): string {
  return String(text || '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n')
    .replace(/\{\{\s*主人公\s*\}\}/g, '主人公')
    .trim();
}

function stayMs(stay: unknown): number {
  if (stay === undefined || stay === null || stay === '' || stay === false) return 0;
  const m = String(stay).match(/([\d.]+)\s*s/i);
  if (m) return Math.max(200, Number(m[1]) * 1000);
  const n = Number(stay);
  if (Number.isFinite(n) && n > 0) return Math.min(20000, n * 1000);
  return 0;
}

/** black.jpg is a pure-black transition placeholder, not an actual CG image. */
export function isBlackFilmUrl(url: string): boolean {
  const raw = String(url || '').split('?')[0];
  const name = raw.slice(raw.lastIndexOf('/') + 1).toLowerCase();
  return /^black(?:[_.-]|$)/.test(name);
}

/**
 * Classic film JPGs are either a single 640x900 still (or pink/white flash card)
 * or a vertical strip of frames, typically 640x14400 = 16 slices of 640x900.
 * Frame height follows width * 900 / 640 (16:9 rotated frame height = 1.40625x width).
 */
export function planFilmSlices(width: number, height: number): { frameHeight: number; count: number } {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const nominalH = Math.round((w * 900) / 640);
  if (nominalH >= 64 && h >= nominalH * 3) {
    const ratio = h / nominalH;
    const count = Math.round(ratio);
    if (count >= 3 && Math.abs(ratio - count) < 0.02) {
      return { frameHeight: h / count, count };
    }
  }
  return { frameHeight: h, count: 1 };
}

interface FilmFrameLike { films?: string[] }

/** First non-black film list within the opening segment of a film scenario. */
export function firstUsableFilmUrls(frames: FilmFrameLike[], searchLimit = 60): string[] {
  if (!Array.isArray(frames)) return [];
  for (const f of frames.slice(0, searchLimit)) {
    const films = (Array.isArray(f?.films) ? f.films : []).filter(u => typeof u === 'string' && u);
    if (films.length && !films.every(u => isBlackFilmUrl(u))) return [...films];
  }
  return [];
}

/** Index of the first frame showing a non-black film, or 0 when none found. */
export function firstRealFilmFrameIndex(frames: FilmFrameLike[], searchLimit = 60): number {
  if (!Array.isArray(frames)) return 0;
  for (let i = 0; i < Math.min(searchLimit, frames.length); i++) {
    const films = (Array.isArray(frames[i]?.films) ? frames[i].films : []).filter(u => typeof u === 'string' && u);
    if (films.length && !films.every(u => isBlackFilmUrl(u))) return i;
  }
  return 0;
}

export function buildFilmManifest(rawInput: unknown, dir6: string): FilmManifest {
  const entries = parseScenarioJson(rawInput);
  const base = `${STATIC_SCEN}/${dir6}`;
  const frames: FilmFrame[] = [];
  let currentFilms: string[] = [];
  let currentBgm: string | null = null;
  let currentLoop = true;
  let currentFps = 8;
  let lastSig = '';

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.bgm) currentBgm = `${base}/${entry.bgm}`;
    if (entry.film !== undefined && entry.film !== null && entry.film !== '') {
      const films: string[] = [];
      if (typeof entry.film === 'string') films.push(`${base}/${entry.film}`);
      else if (Array.isArray(entry.film)) {
        for (const item of entry.film) if (typeof item === 'string' && item) films.push(`${base}/${item}`);
      }
      if (films.length) currentFilms = films;
    }
    if (entry.fps !== undefined) currentFps = Math.max(1, Math.min(30, Number(entry.fps) || 8));
    // Harem classic engine defaults repeat to true and emits explicit repeat:false only on climax (e.g. _c3).
    if (entry.repeat !== undefined) {
      currentLoop = entry.repeat !== false && entry.repeat !== 'false' && entry.repeat !== 0 && entry.repeat !== '0';
    }

    const talks = Array.isArray(entry.talk) && entry.talk.length ? entry.talk : [{ chara: '', words: '' }];
    for (const t of talks) {
      const text = cleanWords(t?.words);
      const voice = t?.voice ? `${base}/${t.voice}` : null;
      const sig = `${currentFilms.join('|')}|${voice}|${text}`;
      if (!text && !voice && sig === lastSig) continue;
      lastSig = sig;
      frames.push({
        name: String(t?.chara || '').trim(),
        text,
        films: [...currentFilms],
        fps: currentFps,
        loop: currentLoop,
        voice,
        bgm: currentBgm,
        stayMs: stayMs(entry.stay),
        transition: entry.transition ? String(entry.transition) : null
      });
    }
  }
  return { version: 1, kind: 'film', dir6, frames };
}
