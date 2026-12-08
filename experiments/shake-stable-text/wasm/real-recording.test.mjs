// Real recordings (recordings/index.json, every file in it): the replay tool must reproduce the recorded page output with the recorded
// algorithm, and the new mode must stay in the knee/limit zone much less than v180 (y at most 10% of the time, x at least 10 points lower).
// Usage: node wasm/real-recording.test.mjs [recording.txt.gz ...]   (default: the whole set in recordings/index.json)
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const dir = path.dirname(fileURLToPath(import.meta.url)), recDir = path.join(dir, '../recordings');
const idx = JSON.parse(fs.readFileSync(path.join(recDir, 'index.json'), 'utf8')).recordings;
const given = process.argv.slice(2);
const files = given.length ? given : idx.map(r => path.join(recDir, r.file));
let ok = true; const rep = (p, n, i = '') => { ok = ok && p; console.log((p ? 'PASS ' : 'FAIL ') + n + (i ? '\n   ' + i : '')); };
if (!given.length) {
  const onDisk = fs.readdirSync(recDir).filter(f => f.endsWith('.txt.gz'));
  rep(onDisk.every(f => idx.some(r => r.file === f)) && idx.every(r => onDisk.includes(r.file)), `recordings/index.json lists exactly the ${onDisk.length} recordings on disk (add new ones with wasm/add-recording.mjs)`);
}
for (const f of files) {
  const name = path.basename(f), out = execFileSync('node', [path.join(dir, 'replay-recording.mjs'), f], { encoding: 'utf8' });
  const row = n => { const l = out.split('\n').find(x => x.startsWith(n + ' ')); const z = l.split('|')[3].match(/(\d+)% \/ (\d+)%/); return { zx: +z[1], zy: +z[2] }; };
  const nw = row('new'), v1 = row('v180');
  rep(/REPRODUCED/.test(out), `${name}: core reproduces the recorded page output`, out.split('\n').filter(l => /^Core vs page/.test(l)).join(''));
  rep(nw.zy <= 10, `${name}: new mode y offset in the knee/limit zone ${nw.zy}% (v180: ${v1.zy}%) must be <= 10%`);
  rep(nw.zx <= v1.zx - 10, `${name}: new mode x offset in the knee/limit zone ${nw.zx}% (v180: ${v1.zx}%) must be at least 10 points lower`);
}
console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
