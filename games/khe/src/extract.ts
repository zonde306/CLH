import { extractLibrary } from './catalog.ts';

export { extractLibrary };

export async function extractRoot(root: string, progress?: (state: unknown) => void) {
  const cb = progress || (() => { /* noop */ });
  const index = extractLibrary(root, cb);
  return { state: 'ready', stats: index.stats || {}, issues: index.issues || [] };
}
