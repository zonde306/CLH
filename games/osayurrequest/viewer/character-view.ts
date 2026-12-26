import { resolveMedia } from './spine-common.ts';

function decodeSegs(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function inferMediaRequest(pathname: string): { kind: string; u: string; v?: string } | null {
  const marker = '/library/media/';
  const idx = pathname.indexOf(marker);
  if (idx < 0) return null;
  const rel = decodeSegs(pathname.slice(idx + marker.length));
  if (rel.startsWith('icon/') && rel.endsWith('.png')) return { kind: 'icon', u: rel.slice(5, -4) };
  if (rel.startsWith('figure/') && rel.endsWith('.png')) {
    const base = rel.slice(7, -4);
    if (base.endsWith('_m')) return { kind: 'figure', u: base.slice(0, -2), v: '1' };
    if (base.endsWith('_s')) return { kind: 'figure', u: base.slice(0, -2), v: '2' };
    return { kind: 'figure', u: base };
  }
  if (rel.startsWith('bg/video-') && rel.endsWith('.jpg')) return { kind: 'bg', u: `video:${rel.slice(8, -4)}` };
  if (rel.startsWith('bg/') && rel.endsWith('.jpg')) return { kind: 'bg', u: rel.slice(3, -4) };
  if (rel.startsWith('cg/thumb/')) return { kind: 'cg', u: rel.slice(9), v: 'thumb' };
  if (rel.startsWith('cg/full/')) return { kind: 'cg', u: rel.slice(8) };
  return null;
}

export function installViewerEnhancements(assetRoot: string): () => void {
  let disposed = false;
  let lightboxToken = 0;

  const onErrorCapture = (ev: Event) => {
    if (disposed) return;
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    if (target.tagName === 'IMG') {
      const img = target as HTMLImageElement;
      if (img.dataset.osayuFallback === '1') return;
      const req = inferMediaRequest(img.src);
      if (!req) return;
      img.dataset.osayuFallback = '1';
      resolveMedia(assetRoot, req.kind, req.u, req.v).then(res => {
        if (disposed) return;
        const u = new URL(res.absUrl, location.origin);
        u.searchParams.set('osayu', String(Date.now()));
        img.src = u.href;
      }).catch(() => {});
      return;
    }
    if (target.tagName === 'AUDIO' && target.id === 'role-voice-player') {
      const audio = target as HTMLAudioElement;
      if (audio.dataset.osayuFallback === '1') return;
      try {
        const pathname = new URL(audio.src, location.origin).pathname;
        const marker = '/library/media/voice/';
        const i = pathname.indexOf(marker);
        if (i < 0) return;
        const key = decodeSegs(pathname.slice(i + marker.length)).replace(/\.mp3$/i, '');
        audio.dataset.osayuFallback = '1';
        resolveMedia(assetRoot, 'voice', key).then(res => {
          if (disposed) return;
          audio.src = `${res.absUrl}${res.absUrl.includes('?') ? '&' : '?'}osayu=${Date.now()}`;
          audio.play().catch(() => {});
        }).catch(() => {});
      } catch { /* ignore */ }
    }
  };
  // Audio error events also do not bubble: listen in capture phase.
  document.addEventListener('error', onErrorCapture, true);

  const onClickCapture = (ev: MouseEvent) => {
    if (disposed) return;
    const el = ev.target as HTMLElement | null;
    if (!el) return;
    const voiceBtn = el.closest('#role-voices .voice-choice') as HTMLElement | null;
    if (voiceBtn) {
      const audio = document.getElementById('role-voice-player') as HTMLAudioElement | null;
      if (audio) delete audio.dataset.osayuFallback;
      return;
    }
    const imgBtn = el.closest('#role-media .role-image') as HTMLElement | null;
    if (imgBtn) {
      const thumb = imgBtn.querySelector('img') as HTMLImageElement | null;
      if (!thumb) return;
      const marker = '/library/media/cg/thumb/';
      const figMarker = '/library/media/figure/';
      let key = '';
      let figSrc = '';
      try {
        const p = new URL(thumb.src, location.origin).pathname;
        const i = p.indexOf(marker);
        if (i >= 0) key = decodeSegs(p.slice(i + marker.length));
        else if (p.includes(figMarker)) {
          // HD story figure is already full-resolution; open directly in the lightbox.
          figSrc = thumb.src;
        }
      } catch { key = ''; }
      if (!key && figSrc) {
        setTimeout(() => {
          if (disposed) return;
          const dlg = document.getElementById('image-dialog') as HTMLDialogElement | null;
          const full = document.getElementById('cg-image') as HTMLImageElement | null;
          if (dlg?.open && full) full.src = figSrc;
        }, 60);
        return;
      }
      if (!key) return;
      const token = ++lightboxToken;
      setTimeout(() => {
        if (disposed || token !== lightboxToken) return;
        const dlg = document.getElementById('image-dialog') as HTMLDialogElement | null;
        const full = document.getElementById('cg-image') as HTMLImageElement | null;
        if (!dlg?.open || !full) return;
        resolveMedia(assetRoot, 'cg', key).then(res => {
          if (disposed || token !== lightboxToken || !dlg.open) return;
          full.src = res.absUrl;
        }).catch(() => {});
      }, 60);
    }
  };
  document.addEventListener('click', onClickCapture, true);

  const labelTabs = () => {
    if (disposed) return;
    const host = document.getElementById('role-motions');
    if (!host || host.hidden || !host.children.length) return;
    const id = location.hash.split('/')[1] || '';
    if (!id || id === 'main') {
      // Keep generic labels for overview if needed, still clean.
    }
    const buttons = Array.from(host.querySelectorAll('button'));
    // Read per-button motion model key stored on window-free cache via data-motion-file.
    // Motion file id is m.file (e.g. 'aichat-adult-15007-1'), so we can classify directly from file/id.
    buttons.forEach((btn, i) => {
      const mf = btn.dataset.motionFile || '';
      if (!btn.dataset.osayuOrig) btn.dataset.osayuOrig = btn.textContent || '';
      if (btn.dataset.osayuOrig) btn.title = btn.dataset.osayuOrig;
      let short = `动态 CG ${i + 1}`;
      if (mf.startsWith('aichat-')) short = mf.includes('-adult-') ? `R18互动 ${i + 1}` : `AI互动 ${i + 1}`;
      else if (mf.startsWith('av-')) short = `动态视频 ${i + 1}`;
      else if (mf.startsWith('story-cg-')) short = `剧情CG ${i + 1}`;
      else if (mf.startsWith('spine-preview-')) short = `立绘动态 ${i + 1}`;
      if (btn.textContent !== short) btn.textContent = short;
    });
  };

  const observer = new MutationObserver(() => labelTabs());
  const motionHost = document.getElementById('role-motions');
  if (motionHost) observer.observe(motionHost, { childList: true });
  const charPage = document.getElementById('character-page');
  if (charPage) observer.observe(charPage, { subtree: true, childList: true });
  const hashHandler = () => setTimeout(labelTabs, 50);
  window.addEventListener('hashchange', hashHandler);

  return () => {
    disposed = true;
    document.removeEventListener('error', onErrorCapture, true);
    document.removeEventListener('click', onClickCapture, true);
    window.removeEventListener('hashchange', hashHandler);
    observer.disconnect();
  };
}
