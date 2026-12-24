import { collectExtract } from './extract.ts';

export const SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'];

export function collectionScope(value: unknown = 'all') {
  if (typeof value !== 'string' || !SCOPES.includes(value)) throw new Error('下载分类无效。');
  return value;
}

export async function collect(root: string, options: any = {}) {
  const roles: string[] = Array.isArray(options.roles) ? options.roles : [];
  const scope = collectionScope(options.scope);
  const onProgress = options.onProgress || (() => {});
  const result = await collectExtract(root, {
    roles, scope, fetchResource: options.fetchResource,
    onProgress: (patch: any) => onProgress({ ...patch, state: 'running', scope, roles })
  });
  return result;
}
