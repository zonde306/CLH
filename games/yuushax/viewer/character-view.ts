import { libraryFileUrl, resolveMediaUrl } from './dragonbones.ts';

/** Auto-fetch missing static images and voices from CDN when shell <img>/<audio> hits a local 404. */
export function installViewerEnhancements(assetRoot: string, apiBase: string): void {
  const root = assetRoot.replace(/\/?$/, '/');
  const prefix = root.replace(/^https?:\/\/[^/]+/, '');
  const tryResolve = async (el: HTMLImageElement | HTMLAudioElement, isAudio: boolean) => {
    const rawSrc = el.getAttribute('src') || '';
    if (!rawSrc || (!rawSrc.includes(prefix) && !rawSrc.startsWith(location.origin + prefix))) return;
    const pathPart = rawSrc.startsWith('http') ? new URL(rawSrc).pathname : rawSrc.split('?')[0].split('#')[0];
    const marker = `${prefix.replace(/^\//, '')}`;
    const idx = pathPart.indexOf(marker);
    if (idx < 0) return;
    const rel = decodeURIComponent(pathPart.slice(idx + marker.length));
    if (!rel.startsWith('media/')) return;
    const attempts = Number(el.dataset.yxRetries || '0');
    if (attempts >= 2) return;
    el.dataset.yxRetries = String(attempts + 1);
    try {
      const res = await resolveMediaUrl(root, isAudio ? 'audio' : 'image', rel);
      const url = `${libraryFileUrl(root, res.file)}?yx=${Date.now()}`;
      if (isAudio) {
        el.src = url;
        await (el as HTMLAudioElement).play().catch(() => {});
      } else {
        (el as HTMLImageElement).src = url;
      }
    } catch { /* leave broken image on genuine remote failure */ }
  };

  document.addEventListener('error', event => {
    const t = event.target as HTMLElement | null;
    if (t instanceof HTMLImageElement) void tryResolve(t, false);
    else if (t instanceof HTMLAudioElement) void tryResolve(t, true);
  }, true);

  // Give motion buttons descriptive labels instead of generic "动态 CG N".
  const motionBox = document.getElementById('role-motions');
  if (motionBox) {
    const labelMotions = () => {
      const charTitle = document.getElementById('role-title')?.textContent || '';
      void charTitle;
      motionBox.querySelectorAll<HTMLButtonElement>('button[data-motion-file]').forEach((btn, idx) => {
        if (btn.dataset.yxLabeled === '1') return;
        btn.dataset.yxLabeled = '1';
        btn.title = `动态场景 #${idx + 1}（点击查看原台词字幕、语音与触摸动作）`;
      });
    };
    new MutationObserver(labelMotions).observe(motionBox, { childList: true });
    labelMotions();
  }
  void apiBase;
}
