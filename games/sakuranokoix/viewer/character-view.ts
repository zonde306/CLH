/** Self-heal local library media URLs that 404 because the file was not downloaded yet. */
const inflight = new Map<string, Promise<Record<string, unknown>>>();

function gamePrefix(): string {
  const m = location.pathname.match(/^(\/games\/[^/]+\/)/);
  return m ? m[1] : '/games/sakuranokoix/';
}

async function resolveRemote(kind: string, u: string): Promise<Record<string, unknown>> {
  const key = `${kind}|${u}`;
  const hit = inflight.get(key);
  if (hit) return hit;
  const task = fetch(`${gamePrefix()}api/media-resolve?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`, { cache: 'no-store' })
    .then(async res => {
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body || !body.file) throw new Error(body?.error || `HTTP ${res.status}`);
      return body as Record<string, unknown>;
    })
    .catch(error => {
      inflight.delete(key);
      throw error;
    });
  inflight.set(key, task);
  return task;
}

function parseLocalLibrary(rawSrc: string): { rel: string } | null {
  try {
    const url = new URL(rawSrc, location.href);
    const m = url.pathname.match(/^(\/games\/[^/]+\/)library\/(.+)$/);
    if (!m) return null;
    const prefix = m[1];
    if (prefix !== gamePrefix()) return null;
    const rel = m[2].split('/').map(segment => decodeURIComponent(segment)).join('/');
    return rel.startsWith('media/') ? { rel } : null;
  } catch {
    return null;
  }
}

function healTarget(kind: 'image' | 'audio', rel: string): { u: string } | null {
  if (!rel.startsWith('media/')) return null;
  const rest = rel.slice('media/'.length);
  if (kind === 'image') return rest ? { u: rest } : null;
  if (rest.startsWith('audio/')) {
    const name = rest.slice('audio/'.length).replace(/\.[a-z0-9]+$/i, '');
    return name ? { u: name } : null;
  }
  return null;
}

function markAttempt(el: HTMLElement): boolean {
  const count = Number(el.dataset.saHealAttempts || '0');
  if (count >= 2) return false;
  el.dataset.saHealAttempts = String(count + 1);
  return true;
}

interface HealWindow extends Window {
  __sakuraHealInstalled?: boolean;
}

export function installSelfHeal(): void {
  // SAFETY: window carries only this boolean flag; HealWindow narrows it structurally.
  const w = window as HealWindow;
  if (w.__sakuraHealInstalled) return;
  w.__sakuraHealInstalled = true;
  document.addEventListener('error', event => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const tag = target.tagName;
    if (tag !== 'IMG' && tag !== 'AUDIO') return;
    if (target.dataset.saHealedSrc === '1' && (target.dataset.saHealAttempts === '2')) return;
    const rawSrc = tag === 'IMG' ? (target as HTMLImageElement).currentSrc || (target as HTMLImageElement).src : (target as HTMLAudioElement).currentSrc || (target as HTMLAudioElement).src;
    if (!rawSrc) return;
    const parsed = parseLocalLibrary(rawSrc);
    if (!parsed) return;
    const kind = tag === 'IMG' ? 'image' : 'audio';
    const heal = healTarget(kind, parsed.rel);
    if (!heal) return;
    if (!markAttempt(target)) return;
    resolveRemote(kind, heal.u).then(res => {
      const file = String(res.file || '');
      if (!file) return;
      const url = `${gamePrefix()}library/${file.split('/').map(encodeURIComponent).join('/')}?sa=${Date.now()}`;
      target.dataset.saHealedSrc = '1';
      if (tag === 'IMG') {
        (target as HTMLImageElement).src = url;
      } else {
        const audio = target as HTMLAudioElement;
        audio.src = url;
        audio.play().catch(() => { /* user gesture may be missing */ });
      }
    }).catch(() => { /* leave the element as-is */ });
  }, true);
}
