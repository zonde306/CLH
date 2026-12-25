/**
 * 将玩家社区公开分享的剧情 .bin 场景包整理为种子附加数据 metadata/builtin-scenes.json.gz。
 *
 * 来源（live2dhub T6058 公开分享，游戏 2026-08-26 关服前的玩家自抓剧本）：
 * - feital（#23，天啓.rar）：https://drive.google.com/file/d/1whabpTKsJj6M8jlp884b6uKVPVyTAwnt/view
 * - moeyuitex（#26，天啓Drama.zip）：https://drive.google.com/file/d/10Xes_tXhPdJ3RGVcTdFJ9V54OGErcO1s/view
 *
 * 用法：node --import tsx games/tenkeiprdx/tools/pack-extra-scenes.ts <bin目录1> [bin目录2 ...]
 * 不传参数时默认使用系统临时目录下已解压的 tenkei_feital 与 tenkei_moeyuitex。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decodeSceneBin } from '../src/msgpack-lz4.ts';
import { compactScene } from '../src/scene-codec.ts';

export function collectSceneBins(dirs: string[]): Record<string, any[]> {
  const map: Record<string, any[]> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/^\d+\.bin$/.test(entry.name)) {
        let decoded: any;
        try {
          decoded = decodeSceneBin(new Uint8Array(fs.readFileSync(full)));
        } catch {
          continue;
        }
        const visit = (v: any) => {
          if (!Array.isArray(v)) return;
          if (Array.isArray(v[4]) && v[0] != null && /^\d+$/.test(String(v[0]))) {
            map[String(Number(v[0]))] = compactScene(v);
          } else {
            for (const item of v) visit(item);
          }
        };
        visit(decoded);
      }
    }
  };
  for (const dir of dirs) if (fs.existsSync(dir)) walk(dir);
  return map;
}

export function loadExtraScenesSeed(file = path.resolve(__dirname, 'extra-scenes.json.gz')): Record<string, any[]> {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const dirs = process.argv.slice(2).length
    ? process.argv.slice(2)
    : [path.join(os.tmpdir(), 'tenkei_feital'), path.join(os.tmpdir(), 'tenkei_moeyuitex')];
  const scenes = collectSceneBins(dirs);
  const outFile = path.resolve(__dirname, 'extra-scenes.json.gz');
  fs.writeFileSync(outFile, gzipSync(Buffer.from(JSON.stringify(scenes)), { level: 9 }));
  console.log(`已写入 ${Object.keys(scenes).length} 个外部场景到 ${outFile}（${(fs.statSync(outFile).size / 1048576).toFixed(2)} MiB）`);
}
