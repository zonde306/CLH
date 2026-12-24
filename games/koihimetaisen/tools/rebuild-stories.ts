import path from 'node:path';
import { rebuildLocalStories } from '../src/collect.ts';

async function main() {
  const root = process.argv[2] || path.resolve(process.cwd(), 'parsed-data/koihimetaisen');
  const res = await rebuildLocalStories(root);
  console.log(JSON.stringify(res));
}
main().catch(err => { console.error(err); process.exit(1); });
