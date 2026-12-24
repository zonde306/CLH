// Rebuilds the self-contained Spine 3.8 runtime vendor bundle.
// Requires @pixi-spine/runtime-3.8@3.1.2 available (temp dir or dev node_modules);
// root package.json is intentionally untouched so other games never break.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tempModules = 'C:/Users/zonre/AppData/Local/Temp/spine38/node_modules';
const reqFromTemp = createRequire(path.join(tempModules, 'noop.js'));
const esbuild = createRequire(import.meta.url)('esbuild') || await import('esbuild');

const runtimeDir = path.dirname(reqFromTemp.resolve('@pixi-spine/runtime-3.8/package.json'));
const baseDir = path.dirname(reqFromTemp.resolve('@pixi-spine/base/package.json'));

const stubPlugin = {
  name: 'pixi-stubs',
  setup(build) {
    build.onResolve({ filter: /^@pixi\/(core|display|sprite|mesh-extras|graphics|utils|mesh|ticker|runner|settings)$/ }, args => ({
      path: args.path, namespace: 'pixi-stub'
    }));
    build.onLoad({ filter: /.*/, namespace: 'pixi-stub' }, () => ({
      contents: 'export class Texture {} export class Container {} export class Sprite {} export class SimpleMesh {} export class Graphics {} export function rgb2hex(){return 0;} export function hex2rgb(x,c){return c;}'
    }));
  }
};

const entry = [
  `export * from ${JSON.stringify(path.join(runtimeDir, 'lib/runtime-3.8.es.js'))};`,
  `export { Color, MathUtils, MixBlend, MixDirection, MixBlend as SpineMixBlend } from ${JSON.stringify(path.join(baseDir, 'lib/base.es.js'))};`
].join('\n');

await esbuild.build({
  stdin: { contents: entry, resolveDir: here, loader: 'js' },
  bundle: true, format: 'iife', globalName: 'Spine38',
  platform: 'browser', target: 'chrome120', minify: true, legalComments: 'eof',
  plugins: [stubPlugin],
  outfile: path.join(here, '../viewer/vendor/spine-3.8.js')
});
const outPath = path.join(here, '../viewer/vendor/spine-3.8.js');
fs.appendFileSync(outPath, '\n;globalThis.Spine38 = Spine38;\n');
console.log('Wrote', outPath, fs.statSync(outPath).size, 'bytes');
