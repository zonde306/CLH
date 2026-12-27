import profile from './profile.ts';
import { StellarPlayer, activePlayers } from './player.ts';
import { StellarStoryPlayer } from './story-player.ts';

let lastStoryPlayer: StellarStoryPlayer | null = null;

// SAFETY: CLH shell defines window.CharacterVault.register synchronously before loading game module bundles.
(globalThis as unknown as { CharacterVault: { register: (id: string, profile: unknown) => void } }).CharacterVault.register('stellar_affinity', {
  ...profile,
  Player: StellarPlayer,
  createStoryPlayer: (host: HTMLElement, options: unknown, metadata?: unknown) => {
    const p = new StellarStoryPlayer(host, options, metadata);
    lastStoryPlayer = p;
    const origDestroy = p.destroy.bind(p);
    p.destroy = () => {
      origDestroy();
      if (lastStoryPlayer === p) lastStoryPlayer = null;
    };
    return p;
  },
});

interface HealTarget { rel: string; kind: string; u: string; prefix: string; absUrl: string }

const inflightHeal = new Map<string, Promise<string>>();
const resolvedCache = new Map<string, string>();
let iconsData: { icons: Record<string, string>; files: Record<string, string> } | null = null;
let libPromise: Promise<any> | null = null;

function getLibrary(projectPath: string): Promise<any> {
  if (!libPromise) {
    libPromise = fetch(`${projectPath}library/index.json`, { cache: 'force-cache' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
  }
  return libPromise;
}

function getIcons(): Promise<typeof iconsData> {
  if (iconsData) return Promise.resolve(iconsData);
  const base = location.pathname.match(/^(\/games\/[^/]+)\//)?.[1] || '/games/stellar_affinity';
  return fetch(`${base}/api/icons`).then(r => r.json()).then(j => {
    iconsData = { icons: j?.icons || {}, files: j?.files || {} };
    return iconsData;
  }).catch(() => ({ icons: {}, files: {} }));
}

function parseHealSource(rawSrc: string): HealTarget | null {
  try {
    const u = new URL(rawSrc, location.href);
    const m = u.pathname.match(/^(\/games\/[^/]+\/)library\/(.+)$/);
    if (!m) return null;
    const prefix = m[1];
    const rel = m[2].split('/').map(s => decodeURIComponent(s)).join('/');
    let kind = '', id = '';
    if (rel.startsWith('media/cg/')) { kind = 'cg'; id = rel.slice(9).replace(/\.png$/i, ''); }
    else if (rel.startsWith('media/npc/')) { kind = 'npc'; id = rel.slice(10).replace(/\.png$/i, ''); }
    else if (rel.startsWith('media/icons/')) { kind = 'icon'; id = rel.slice(12).replace(/\.png$/i, ''); }
    else if (rel.startsWith('media/thumbs/')) { kind = 'thumb'; id = rel.slice(12).replace(/\.png$/i, ''); }
    if (!kind || !id) return null;
    return { rel, kind, u: id, prefix, absUrl: u.href };
  } catch { return null; }
}

function requestHeal(t: HealTarget): Promise<string> {
  const key = `${t.prefix}|${t.kind}|${t.u}`;
  const cached = resolvedCache.get(key);
  if (cached) return Promise.resolve(cached);
  let p = inflightHeal.get(key);
  if (!p) {
    p = fetch(`${t.prefix}api/media-resolve?k=${encodeURIComponent(t.kind)}&u=${encodeURIComponent(t.u)}`)
      .then(async r => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.file) throw new Error(j.error || '媒体解包失败');
        const local = `${t.prefix}library/${String(j.file).split('/').map(encodeURIComponent).join('/')}`;
        resolvedCache.set(key, local);
        return local;
      })
      .catch(err => { inflightHeal.delete(key); throw err; });
    inflightHeal.set(key, p);
    setTimeout(() => inflightHeal.delete(key), 15_000);
  }
  return p;
}

function healImage(img: HTMLImageElement) {
  const raw = img.getAttribute('src') || '';
  if (!raw || raw.startsWith('data:')) return;
  if (img.dataset.saHealedSrc && img.dataset.saHealedSrc === raw) return;
  const t = parseHealSource(raw);
  if (!t) return;
  if (t.kind === 'icon' && iconsData?.files?.[t.rel]) {
    const u = iconsData.files[t.rel];
    img.dataset.saHealedSrc = u;
    img.src = u;
    return;
  }
  if (img.dataset.saHealBusy === raw) return;
  img.dataset.saHealBusy = raw;
  requestHeal(t).then(url => {
    if (!img.isConnected) return;
    img.dataset.saHealedSrc = url;
    img.src = url;
    delete img.dataset.saHealBusy;
  }).catch(() => {
    delete img.dataset.saHealBusy;
  });
}

function scanMedia(rootDoc: ParentNode) {
  for (const img of Array.from(rootDoc.querySelectorAll('img'))) {
    if (img.id === 'sa-ignore' || img.classList.contains('sa-bg-img')) continue;
    const raw = img.getAttribute('src') || '';
    if (!raw || raw.startsWith('data:')) continue;
    if (parseHealSource(raw)) healImage(img);
  }
}

let roleDescDoneFor = '';
function enrichRoleDescription() {
  const forms = document.getElementById('portrait-forms');
  const charId = forms?.dataset.characterId || '';
  if (!charId || charId === roleDescDoneFor) return;
  const descEl = document.getElementById('role-description');
  if (!descEl) return;
  const base = location.pathname.match(/^(\/games\/[^/]+)\//)?.[1] || '/games/stellar_affinity';
  getLibrary(`${base}/`).then(lib => {
    const ch = (lib?.characters || []).find((c: any) => c.id === charId);
    if (ch && forms.dataset.characterId === charId && ch.description) {
      roleDescDoneFor = charId;
      const zh = ch.descriptionZh && ch.descriptionZh !== ch.description ? `\n\n繁中简介：${ch.descriptionZh}` : '';
      descEl.textContent = `${ch.description}${zh}`;
      descEl.style.whiteSpace = 'pre-wrap';
    }
  });
}

function onMediaError(e: Event) {
  const target = e.target;
  if (!(target instanceof HTMLImageElement)) return;
  healImage(target);
}

// Voice click interception: resolve un-downloaded voice clip via /api/media-resolve before playing.
let currentVoiceKey = '';
function installVoiceInterceptor() {
  document.addEventListener('click', e => {
    const t = e.target as HTMLElement | null;
    const btn = t?.closest?.('#role-voices .voice-choice') as HTMLButtonElement | null;
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const voiceFile = btn.dataset.voiceFile || '';
    const last = voiceFile.split('/').pop() || '';
    const u = decodeURIComponent(last).replace(/\.(m4a|mp3|ogg|wav)$/i, '');
    if (!u) return;
    const audio = document.getElementById('role-voice-player') as HTMLAudioElement | null;
    const labelEl = btn.querySelector('.voice-label')?.textContent || u;
    const allBtns = Array.from(document.querySelectorAll<HTMLElement>('#role-voices .voice-choice'));
    if (currentVoiceKey === voiceFile && audio && !audio.paused) {
      audio.pause();
      currentVoiceKey = '';
      for (const b of allBtns) b.setAttribute('aria-pressed', 'false');
      return;
    }
    for (const b of allBtns) b.setAttribute('aria-pressed', String(b === btn));
    const titleEl = document.getElementById('role-voice-title');
    if (titleEl) { titleEl.hidden = false; titleEl.textContent = labelEl; }
    const base = location.pathname.match(/^(\/games\/[^/]+)\//)?.[1] || '/games/stellar_affinity';
    const audioId = `voice-btn-${Date.now()}`;
    btn.dataset.voiceReq = audioId;
    fetch(`${base}/api/media-resolve?k=voice&u=${encodeURIComponent(u)}`)
      .then(async r => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.file) throw new Error(j.error || '语音未找到');
        if (btn.dataset.voiceReq !== audioId || !btn.isConnected) return;
        if (!audio) return;
        currentVoiceKey = voiceFile;
        const relUrl = `${base}/library/${String(j.file).split('/').map(encodeURIComponent).join('/')}`;
        audio.hidden = false;
        audio.src = relUrl;
        audio.play().catch(() => {});
      })
      .catch(() => {
        if (titleEl) titleEl.textContent = `${labelEl}（该条官方语音包暂未配信）`;
      });
  }, true);
}

export function installSelfHeal(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('error', onMediaError, true);
  installVoiceInterceptor();
  getIcons().then(() => {
    scanMedia(document);
    enrichRoleDescription();
  });
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      scanMedia(document);
      if (iconsData) for (const img of Array.from(document.querySelectorAll('img'))) {
        const raw = img.getAttribute('src') || '';
        if (raw.startsWith('/games/') || raw.includes('/library/media/icons/')) {
          const t = parseHealSource(raw);
          if (t?.kind === 'icon' && iconsData.files[t.rel]) img.src = iconsData.files[t.rel];
        }
      }
      enrichRoleDescription();
    });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  // Also heal images already in error state shortly after startup (image error can fire before listener attach).
  setTimeout(() => scanMedia(document), 500);
  setTimeout(() => scanMedia(document), 2000);
}

installSelfHeal();

// SAFETY: Attaches a namespaced debug handle onto globalThis for browser E2E assertions.
(globalThis as unknown as Record<string, unknown>).__stellarDebug = {
  StellarPlayer,
  StellarStoryPlayer,
  installSelfHeal,
  requestHeal,
  currentStoryPlayer: () => lastStoryPlayer,
  activePlayers,
};
