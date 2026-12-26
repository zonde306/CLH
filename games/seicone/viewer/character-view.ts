import { libraryFileUrl, resolveMediaUrl } from './dragonbones.ts';
import { motionMetaByFile } from './motion-labels.ts';

/** Auto-fetch missing static images and voices from CDN when shell <img>/<audio> hits a local 404. */
export function installViewerEnhancements(assetRoot: string, _apiBase: string): void {
  // SAFETY: globalThis in browser holds arbitrary expando properties from multiple game modules.
  const g = globalThis as Record<string, unknown>;
  if (g.__scEnhancementsInstalled) return;
  g.__scEnhancementsInstalled = true;

  const root = assetRoot.replace(/\/?$/, '/');
  const tryResolve = async (el: HTMLImageElement | HTMLAudioElement, isAudio: boolean) => {
    const rawSrc = el.getAttribute('src') || '';
    if (!rawSrc) return;
    let pathPart = rawSrc;
    try { pathPart = rawSrc.startsWith('http') ? new URL(rawSrc).pathname : rawSrc.split('?')[0].split('#')[0]; } catch { return; }
    const marker = 'library/media/';
    const idx = pathPart.indexOf(marker);
    if (idx < 0 || !pathPart.includes('/games/seicone/')) return;
    const rel = decodeURIComponent(pathPart.slice(idx + 'library/'.length));
    if (!rel.startsWith('media/')) return;
    const attempts = Number(el.dataset.scRetries || '0');
    if (attempts >= 2) return;
    el.dataset.scRetries = String(attempts + 1);
    try {
      const res = await resolveMediaUrl(root, isAudio ? 'audio' : 'image', rel);
      const url = `${libraryFileUrl(root, res.file)}?sc=${Date.now()}`;
      if (isAudio) {
        const audioEl = el as HTMLAudioElement;
        audioEl.src = url;
        // Shell voice audition triggered playback before the local 404; resume once resolved.
        audioEl.play().catch(() => {});
      } else {
        (el as HTMLImageElement).src = url;
      }
    } catch { /* remote unavailable */ }
  };

  document.addEventListener('error', event => {
    const t = event.target as HTMLElement | null;
    if (t instanceof HTMLImageElement) void tryResolve(t, false);
    else if (t instanceof HTMLAudioElement) void tryResolve(t, true);
  }, true);

  const labelMotions = () => {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#role-motions button[data-motion-file]'))) {
      const file = btn.dataset.motionFile || '';
      const m = motionMetaByFile.get(file);
      if (!m) continue;
      if (btn.textContent !== m.label) btn.textContent = String(m.label);
      let kindHint = 'DragonBones 动作模型，可用上方下拉框切换动作';
      if (m.kind === 'video') kindHint = '点击播放 MP4 亲密视频（原生播放器控制声音/进度）';
      else if (m.kind === 'scene') kindHint = 'R18/动态场景：内置原台词字幕与语音，支持连播、下一句与触摸互动';
      btn.title = `${m.label} — ${kindHint}`;
    }
  };
  new MutationObserver(labelMotions).observe(document.documentElement, { subtree: true, childList: true });
  labelMotions();
}
