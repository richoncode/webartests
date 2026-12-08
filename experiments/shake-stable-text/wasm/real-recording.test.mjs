// Real iPhone recording (v180, recorded in the page on 2026-12-07 by Richard): the replay tool must reproduce the page, v180 must be
// unchanged, and the new mode must pin much less and stay out of the limit zone more than v180. Usage: node wasm/real-recording.test.mjs
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const out = execFileSync('node', [path.join(dir, 'replay-recording.mjs'), path.join(dir, 'fixtures/iphone-rec1-v180.txt.gz')], { encoding: 'utf8' });
let ok = true; const rep = (p, n, i = '') => { ok = ok && p; console.log((p ? 'PASS ' : 'FAIL ') + n + (i ? '\n   ' + i : '')); };
const row = n => { const l = out.split('\n').find(x => x.startsWith(n + ' ')); const c = l.split('|').map(s => s.trim()); const z = c[3].match(/(\d+)% \/ (\d+)%/); return { zx: +z[1], zy: +z[2] }; };
const nw = row('new'), v1 = row('v180');
rep(/REPRODUCED/.test(out), 'core (v180, unchanged baseline) reproduces the recorded page output', out.split('\n').filter(l => /^Core vs page/.test(l)).join(''));
rep(nw.zy <= 10, `new mode: y offset in the limit zone ${nw.zy}% of the time (v180: ${v1.zy}%) must be <= 10%`);
rep(nw.zx < v1.zx - 20, `new mode: x offset in the limit zone ${nw.zx}% (v180: ${v1.zx}%) must be at least 20 points lower`);
console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
