import { collect, defaultRoot } from '../src/collect.ts';

const root = process.argv[2] || defaultRoot();
collect(root).then(res => {
  console.log('COLLECT_RESULT', JSON.stringify(res));
  process.exit(res.missingVoiceKeys.length ? 0 : 0);
}).catch(err => {
  console.error('COLLECT_ERROR', err);
  process.exit(1);
});
