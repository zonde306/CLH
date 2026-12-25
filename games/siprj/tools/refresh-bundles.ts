import path from 'node:path';
import { refreshBundleMap } from '../src/bundle-refresh.ts';

async function main() {
  // Usage: node --import tsx games/siprj/tools/refresh-bundles.ts [appRv] [rootDir]
  //   appRv e.g. v2.14.0_b07fb96baaab37ba6b2cb29f514b3655 (omit to use saved config / default)
  //   rootDir defaults to <repo>/parsed-data/siprj
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const appRv = process.argv[2] || undefined;
  const rootDir = process.argv[3] ? path.resolve(process.argv[3]) : path.join(repoRoot, 'parsed-data/siprj');
  const res = await refreshBundleMap(rootDir, { appRv, force: Boolean(appRv) });
  console.log('Bundle map refresh result:', JSON.stringify(res));
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
