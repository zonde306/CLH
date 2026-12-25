function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0;
}

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter((character: any) => {
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    return [character.name, character.nickname || '', character.cv || '', character.id, character.isCollection ? '全剧情 目录 主线' : '']
      .join(' ').toLowerCase().includes(search);
  });
}

export function readFavorites(value?: string): Set<string> {
  try {
    const items = JSON.parse(value || '[]');
    return new Set(Array.isArray(items) ? items.filter(validId) : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash?: string) {
  const [tab, id, section] = String(hash || '').replace(/^#/, '').split('/');
  return {
    tab: (['characters', 'favorites'].includes(tab) ? tab : 'characters') as 'characters' | 'favorites',
    id: ['characters', 'favorites'].includes(tab) && validId(id) ? id : null,
    section: ['stories', 'voices', 'presentation', 'gallery'].includes(section) ? section : 'presentation',
  };
}

export function routeHash(tab: string, id?: string, section = 'presentation') {
  return '#' + tab + (id ? '/' + id + '/' + section : '');
}

export function portraitStatus(character: any) {
  const n = (character.portraits || []).length;
  return n ? `已收录 ${n} 个立绘形态` : '暂无立绘';
}

export function roleContent(library: any, character: any) {
  const portraits = (character.portraits || []).filter((item: any) => item.model || item.file);
  const cg = (character.cg || []).filter((item: any) => item.file);
  const voices = (character.voices || []).filter((item: any) => item.file);
  const stIds = new Set<string>(character.stories || []);
  const stories = (library?.stories || []).filter((s: any) =>
    s.downloaded !== false && (stIds.has(s.id) || (s.characters || []).includes(character.id)) && s.file);
  const memberIds = new Set<string>([character.id, ...((character.skins || []).map((s: any) => s.id))]);
  // Dynamic Live2D gallery items (both local and downloadable-on-demand via Player).
  const motions = character.isCollection ? [] : (library?.skeletons || [])
    .filter((sk: any) => sk.kind === 'cg' && memberIds.has(sk.character))
    .map((sk: any) => ({ ...sk, file: sk.file || `unresolved-${sk.id}` }));
  return { portraits, cg, voices, stories, motions };
}
