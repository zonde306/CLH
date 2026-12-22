'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { writeAtomicFileSync } = require('../../../app/atomic-file.ts');

const SOURCE_HOST = 'https://res.midogar.saikyo.biz';
const VALID_SCOPES = ['all', 'portraits', 'cg', 'voices', 'stories'];

function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (fallback !== undefined) return fallback; throw error; }
}
function writeJson(file: string, data: unknown) { writeAtomicFileSync(file, JSON.stringify(data)); }
function readCatalog(root: string) {
  const file = path.join(root, 'metadata/catalog.json');
  if (!fs.existsSync(file)) throw new Error('午夜少女R 角色目录尚未初始化。');
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!catalog || !Array.isArray(catalog.characters)) throw new Error('午夜少女R 角色目录无效。');
  return catalog;
}
function canonicalId(value: unknown) {
  return typeof value === 'string' && (/^main$/.test(value) || /^\d{1,6}$/.test(value) || /^fairy-\d{1,6}$/.test(value)) ? value : null;
}
function collectionScope(scope: unknown = 'all') {
  if (!VALID_SCOPES.includes(scope as string)) throw new Error('午夜少女R 支持立绘、CG、角色语音或剧情索引下载。');
  return scope as string;
}
function allowedAssetUrl(url: unknown) {
  if (typeof url !== 'string') return false;
  try { return new URL(url).origin === SOURCE_HOST; } catch { return false; }
}
function roleSpecs(role: any, scope: string) {
  const specs: any[] = [];
  if (['all', 'portraits'].includes(scope)) specs.push(...(role.portraits || []));
  if (['all', 'cg'].includes(scope)) specs.push(...(role.cg || []));
  if (['all', 'voices'].includes(scope)) specs.push(...(role.voices || []));
  return specs.filter(spec => spec && allowedAssetUrl(spec.url));
}

export { SOURCE_HOST, VALID_SCOPES, readJson, writeJson, readCatalog, canonicalId, collectionScope, allowedAssetUrl, roleSpecs };
