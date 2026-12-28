import { CodenexiaSource } from './source.ts';

const sources = new Map<string, CodenexiaSource>();

export function getSource(root: string): CodenexiaSource {
  let s = sources.get(root);
  if (!s) {
    s = new CodenexiaSource({ root });
    sources.set(root, s);
  }
  return s;
}

export const SUPPORTED_MEDIA_KINDS = ['spine', 'image', 'image-h', 'audio'];

export interface ResolvedSpineMedia {
  kind: 'spine';
  u: string;
  skel: string;
  atlas: string;
  pages: string[];
}

export interface ResolvedBinaryMedia {
  kind: 'image' | 'audio';
  u: string;
  file: string;
}

export async function resolveSpineMedia(root: string, u: string): Promise<ResolvedSpineMedia> {
  const s = getSource(root);
  const r = await s.resolveSpine(u);
  return { kind: 'spine', u: r.u, skel: r.skel, atlas: r.atlas, pages: r.pages || [] };
}

export async function resolveImageMedia(root: string, u: string): Promise<ResolvedBinaryMedia> {
  const s = getSource(root);
  const r = await s.resolveImage(u);
  return { kind: 'image', u, file: r.file };
}

export async function resolveAudioMedia(root: string, u: string): Promise<ResolvedBinaryMedia> {
  const s = getSource(root);
  const r = await s.resolveAudio(u);
  return { kind: 'audio', u, file: r.file };
}

export async function resolveMedia(root: string, kind: string, u: string) {
  if (kind === 'spine') return resolveSpineMedia(root, u);
  if (kind === 'audio') return resolveAudioMedia(root, u);
  return resolveImageMedia(root, u);
}
