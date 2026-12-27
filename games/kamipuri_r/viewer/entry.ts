import profile from './profile.ts';
import { KamipuriMotionPlayer } from './player.ts';
import { KamipuriStoryPlayer } from './story-player.ts';

// SAFETY: CLH shell defines window.CharacterVault.register before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('kamipuri_r', {
  ...profile,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) =>
    new KamipuriStoryPlayer(host, options, metadata),
});

// Self-heal shell static <img>/<audio> tags whose library/media/... files have not been downloaded yet:
// call /api/media-resolve to download/composite them into library/ then point the element at the local file.
const inflightHeal = new Map<string, Promise<string>>();
let selfHealInstalled = false;
let inlineIconsPromise: Promise<Record<string, string>> | null = null;
const healResolvedCache = new Map<string, string>();

function loadInlineIcons(): Promise<Record<string, string>> {
  if (!inlineIconsPromise) {
    inlineIconsPromise = fetch('/games/kamipuri_r/api/icons').then(r => r.json()).then(j => (j && typeof j === 'object' ? j : {})).catch(() => ({}));
  }
  return inlineIconsPromise;
}

function healBrokenIconsNow(icons: Record<string, string>): void {
  for (const el of Array.from(document.querySelectorAll('img'))) {
    if (el.complete && el.naturalWidth > 0) continue;
    const found = healUrlForSource(el.src || el.getAttribute('src') || '');
    if (found && icons[found.rel]) el.src = icons[found.rel];
  }
}

function healUrlForSource(rawSrc: string): { rel: string; absUrl: string } | null {
  try {
    const u = new URL(rawSrc, location.href);
    const marker = '/games/kamipuri_r/library/';
    const idx = u.pathname.indexOf(marker);
    if (idx < 0) return null;
    const encodedRel = u.pathname.slice(idx + marker.length);
    const rel = encodedRel.split('/').map(s => decodeURIComponent(s)).join('/');
    if (!rel.startsWith('media/')) return null;
    return { rel, absUrl: u.href };
  } catch { return null; }
}

function requestHeal(rel: string): Promise<string> {
  let p = inflightHeal.get(rel);
  if (!p) {
    const url = `/games/kamipuri_r/api/media-resolve?k=image&u=${encodeURIComponent(rel)}`;
    p = fetch(url).then(async r => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.file) throw new Error(j.error || '媒体自愈下载失败');
      return `/games/kamipuri_r/${String(j.url || `library/${j.file}`)}`;
    }).catch(err => {
      // Never cache a rejected promise — subsequent elements must be able to retry immediately.
      inflightHeal.delete(rel);
      throw err;
    });
    inflightHeal.set(rel, p);
    setTimeout(() => inflightHeal.delete(rel), 30_000).unref?.();
  }
  return p;
}

function healIntoElement(target: HTMLImageElement | HTMLMediaElement, rel: string, attempt: number): void {
  const cached = healResolvedCache.get(rel);
  if (cached) {
    const freshSrc = `${cached}?heal=${Date.now()}`;
    target.src = freshSrc;
    if (target.tagName === 'AUDIO') (target as HTMLAudioElement).play().catch(() => {});
    return;
  }
  loadInlineIcons().then(icons => {
    if (icons[rel]) {
      target.src = icons[rel];
      return;
    }
    return requestHeal(rel).then(newSrc => {
      healResolvedCache.set(rel, newSrc);
      const freshSrc = `${newSrc}?heal=${Date.now()}`;
      target.src = freshSrc;
      if (target.tagName === 'AUDIO') (target as HTMLAudioElement).play().catch(() => {});
    });
  }).catch(() => {
    if (attempt >= 4 || !target.isConnected) return;
    setTimeout(() => {
      if (target.isConnected) healIntoElement(target, rel, attempt + 1);
    }, 1500 * 2 ** attempt);
  });
}

function onMediaError(e: Event): void {
  const target = e.target;
  if (!(target instanceof HTMLImageElement || target instanceof HTMLMediaElement)) return;
  const src = target.currentSrc || target.src || (target instanceof HTMLImageElement ? target.getAttribute('src') || '' : '');
  const found = healUrlForSource(src);
  if (!found) return;
  if ((target as HTMLElement).dataset.healSrc === src) return;
  (target as HTMLElement).dataset.healSrc = src;
  healIntoElement(target, found.rel, 0);
}

export function installSelfHeal(): void {
  if (selfHealInstalled || typeof window === 'undefined') return;
  selfHealInstalled = true;
  window.addEventListener('error', onMediaError, true);
  loadInlineIcons().then(icons => {
    if (!Object.keys(icons).length) return;
    healBrokenIconsNow(icons);
    const observer = new MutationObserver(() => healBrokenIconsNow(icons));
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 15_000);
  });
}

installSelfHeal();

(globalThis as unknown as Record<string, unknown>).__kamipuriDebug = {
  KamipuriMotionPlayer,
  KamipuriStoryPlayer,
  installSelfHeal,
  requestHeal,
};
