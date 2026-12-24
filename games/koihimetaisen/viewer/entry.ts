import profile, { roleContent, catalogCharacters, readFavorites, readRoute, routeHash } from './profile.ts';
import { KoihimeStoryPlayer } from './story-player.ts';

let currentLibrary: any = null;
const emotionChoice = new Map<string, string>();

function roleContentTracked(library: any, character: any) {
  currentLibrary = library;
  schedulePortraitSync();
  return roleContent(library, character);
}

function canonicalLabel(emotionId: string) {
  return `表情 ${emotionId}`;
}

const syncState: { overlay: HTMLElement | null; img: HTMLImageElement | null; bar: HTMLElement | null; redirectKey: string } = {
  overlay: null, img: null, bar: null, redirectKey: ''
};

function ensureElements(stage: HTMLElement) {
  // shell 重新渲染立绘舞台时可能恢复旧的子节点，始终以 DOM 现有节点为准并清除重复副本。
  const overlays = Array.from(stage.querySelectorAll(':scope > .kh-emotion-overlay')) as HTMLElement[];
  for (const extra of overlays.slice(1)) extra.remove();
  if (overlays[0]?.querySelector('img')) {
    syncState.overlay = overlays[0];
    syncState.img = overlays[0].querySelector('img');
  } else {
    if (overlays[0]) overlays[0].remove();
    const overlay = document.createElement('div');
    overlay.className = 'kh-emotion-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    const img = document.createElement('img');
    img.alt = '';
    overlay.append(img);
    stage.append(overlay);
    syncState.overlay = overlay;
    syncState.img = img;
  }

  const bars = Array.from(stage.querySelectorAll(':scope > .kh-emotion-bar')) as HTMLElement[];
  for (const extra of bars.slice(1)) extra.remove();
  if (bars[0]) {
    syncState.bar = bars[0];
  } else {
    const bar = document.createElement('div');
    bar.className = 'kh-emotion-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '切换立绘表情');
    stage.append(bar);
    syncState.bar = bar;
  }
}

function hidePortraitExtras() {
  if (syncState.overlay) syncState.overlay.hidden = true;
  if (syncState.bar) syncState.bar.hidden = true;
  document.body.classList.remove('kh-story-group-role');
}

function syncPortrait() {
  const forms = document.getElementById('portrait-forms');
  const art = document.getElementById('role-art') as HTMLImageElement | null;
  const stage = document.getElementById('role-portrait-stage');
  const panel = document.getElementById('role-panel-presentation');
  if (!forms || !art || !stage || !panel) return hidePortraitExtras();

  let character: any = null;
  if (currentLibrary) {
    character = (currentLibrary.characters || []).find((item: any) => item.id === forms.dataset.characterId);
  }
  const isGroup = character?.kind === 'story-group';
  document.body.classList.toggle('kh-story-group-role', isGroup);

  if (isGroup && !panel.hidden) {
    // 剧情合集没有立绘，自动切到剧情页签。
    const key = `${character.id}:${location.hash}`;
    if (syncState.redirectKey !== key) {
      syncState.redirectKey = key;
      const storiesTab = document.getElementById('role-tab-stories') as HTMLButtonElement | null;
      if (storiesTab) storiesTab.click();
    }
  }
  if (isGroup || panel.hidden) { hidePortraitExtrasIfGroup(isGroup); return; }

  if (!character || !Array.isArray(character.portraits) || !character.portraits.length) {
    if (syncState.overlay) syncState.overlay.hidden = true;
    if (syncState.bar) syncState.bar.hidden = true;
    return;
  }
  const phase = forms.dataset.phase;
  const slot = character.portraits.find((item: any) => item.phase === phase) || character.portraits[0];
  if (!slot || art.hidden || !art.src) {
    if (syncState.overlay) syncState.overlay.hidden = true;
  }
  ensureElements(stage);
  const overlay = syncState.overlay!;
  const img = syncState.img!;
  const bar = syncState.bar!;

  const emotions: any[] = Array.isArray(slot.emotions) ? slot.emotions : [];
  const chosenId = emotionChoice.get(slot.phase) || slot.emotionId || (emotions[0]?.emotionId ?? '');
  const activeEmotion = emotions.find(item => item.emotionId === chosenId) || null;
  if (activeEmotion?.rect) {
    const rArt = art.getBoundingClientRect();
    const rStage = stage.getBoundingClientRect();
    const side = Math.min(rArt.width, rArt.height);
    if (side > 10) {
      overlay.style.left = `${rArt.left - rStage.left + (rArt.width - side) / 2}px`;
      overlay.style.top = `${rArt.top - rStage.top + (rArt.height - side) / 2}px`;
      overlay.style.width = `${side}px`;
      overlay.style.height = `${side}px`;
      const src = typeof activeEmotion.file === 'string' ? assetUrl(activeEmotion.file) : '';
      if (src && img.getAttribute('src') !== src) img.src = src;
      const rect = activeEmotion.rect;
      img.style.left = `${(rect.x / 2000) * 100}%`;
      img.style.top = `${(rect.y / 2000) * 100}%`;
      img.style.width = `${(rect.w / 2000) * 100}%`;
      img.style.height = `${(rect.h / 2000) * 100}%`;
      img.hidden = false;
      overlay.hidden = !src;
    } else overlay.hidden = true;
  } else overlay.hidden = true;

  if (emotions.length > 1) {
    const key = `${character.id}:${slot.phase}:${emotions.map(e => e.emotionId).join(',')}:${chosenId}`;
    if (bar.dataset.key !== key) {
      bar.dataset.key = key;
      bar.replaceChildren(...emotions.map(item => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'kh-emotion-choice';
        button.textContent = canonicalLabel(item.emotionId);
        button.setAttribute('aria-pressed', String(item.emotionId === activeEmotion?.emotionId));
        button.addEventListener('click', event => {
          event.stopPropagation();
          event.preventDefault();
          emotionChoice.set(slot.phase, item.emotionId);
          syncPortrait();
        });
        return button;
      }));
    }
    bar.hidden = false;
  } else bar.hidden = true;
}

function hidePortraitExtrasIfGroup(isGroup: boolean) {
  if (isGroup || !location.hash.includes('/presentation')) {
    if (syncState.overlay) syncState.overlay.hidden = true;
    if (syncState.bar) syncState.bar.hidden = true;
  } else if (!isGroup) {
    const panel = document.getElementById('role-panel-presentation');
    if (panel?.hidden) {
      if (syncState.overlay) syncState.overlay.hidden = true;
      if (syncState.bar) syncState.bar.hidden = true;
    }
  }
}

function assetUrl(file: string) {
  // shell 的 asset() 由会话路径决定，立绘 overlay 与 #role-art 同源：直接用相对会话路径解析。
  const art = document.getElementById('role-art') as HTMLImageElement | null;
  if (art?.src) {
    const base = art.src.split('/library/')[0];
    if (base) return `${base}/library/${file.split('/').map(encodeURIComponent).join('/')}`;
  }
  return file;
}

let queued = 0;
function schedulePortraitSync() {
  if (queued) return;
  queued = window.setTimeout(() => { queued = 0; syncPortrait(); }, 60);
}

function initObserver() {
  if (document.body.dataset.khInit === '1') return;
  document.body.dataset.khInit = '1';
  const forms = document.getElementById('portrait-forms');
  const art = document.getElementById('role-art');
  if (forms) new MutationObserver(schedulePortraitSync).observe(forms, {
    attributes: true, childList: true, subtree: true, attributeFilter: ['data-phase', 'data-character-id']
  });
  if (art) new MutationObserver(schedulePortraitSync).observe(art, { attributes: true, attributeFilter: ['src', 'hidden'] });
  window.addEventListener('hashchange', schedulePortraitSync);
  window.addEventListener('resize', schedulePortraitSync);
  window.setInterval(schedulePortraitSync, 1500);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initObserver, { once: true });
else initObserver();

(globalThis as any).CharacterVault.register('koihimetaisen', {
  ...profile,
  catalogCharacters: (...args: Parameters<typeof catalogCharacters>) => {
    currentLibrary = args[0];
    return catalogCharacters(...args);
  },
  readFavorites,
  readRoute,
  routeHash,
  roleContent: roleContentTracked,
  storyHostId: 'koihimetaisen-reader',
  storyEngine: () => 'koihimetaisen',
  createStoryPlayer: (host: HTMLElement, options: any) => new KoihimeStoryPlayer(host, options)
});
