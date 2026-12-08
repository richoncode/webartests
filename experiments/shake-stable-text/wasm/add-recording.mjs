// Add a real recording to the training/fixture set: gzips it into recordings/, and appends its facts to recordings/index.json.
// Usage: node wasm/add-recording.mjs <recording.txt|.gz> "<one-line motion description>" ["<YYYY-MM-DD HH:MM PST>"] ["<notes>"]
// The time defaults to now (box clock, America/Los_Angeles); pass the time Richard actually recorded it if you know it.
import fs from 'fs';
import zlib from 'zlib';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
const dir = path.dirname(fileURLToPath(import.meta.url)), recDir = path.join(dir, '../recordings'), idxFile = path.join(recDir, 'index.json');
const [src, motion, when, notes] = process.argv.slice(2);
if (!src || !motion) { console.error('usage: node wasm/add-recording.mjs <recording> "<motion description>" ["YYYY-MM-DD HH:MM PST"] ["<notes>"]'); process.exit(2); }
let raw = fs.readFileSync(src); if (src.endsWith('.gz')) raw = zlib.gunzipSync(raw);
const text = raw.toString('utf8'), lines = text.split('\n');
const head = lines.find(l => l.startsWith('# SSTREC1')); if (!head) throw new Error('not an SSTREC1 recording');
const H = Object.fromEntries(head.slice(10).trim().split(/\s+/).map(kv => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
const ev = lines.slice(lines.indexOf('[events]') + 1, lines.indexOf('[frames]')).filter(l => l && !l.startsWith('#'));
const fr = lines.slice(lines.indexOf('[frames]') + 1, lines.indexOf('[end]')).filter(l => l && !l.startsWith('#'));
const dur = +(fr[fr.length - 1].split(',')[0]) / 1000;
const idx = fs.existsSync(idxFile) ? JSON.parse(fs.readFileSync(idxFile, 'utf8')) : { note: 'Real recordings (SSTREC1), newest last. Add with: node wasm/add-recording.mjs', recordings: [] };
const n = String(idx.recordings.length + 1).padStart(3, '0');
const now = new Date().toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 16) + ' PST';
const when2 = when || now, day = when2.slice(0, 10);
const file = `rec${n}-${day}-${H.algo}.txt.gz`;
fs.writeFileSync(path.join(recDir, file), zlib.gzipSync(raw, { level: 9 }));
const entry = { file, recorded: when2, algo: H.algo, device: (() => { const u = H.ua || ''; const m = u.match(/OS_([\d_]+)_like/), c = u.match(/CriOS\/(\d+)/); return `${/iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : 'unknown'}${m ? ', iOS ' + m[1].replace(/_/g, '.') : ''}${c ? ', Chrome (CriOS ' + c[1] + ')' : /Safari/.test(u) ? ', Safari' : ''}`; })(), ua: H.ua, screen: H.screen, dpr: +H.dpr, pxPerMm: +H.pxPerMm, scaleSource: H.scaleSource, limitsPx: H.limitsPx,
  durationSec: +dur.toFixed(1), events: ev.length, frames: fr.length, wasm: H.wasm, page: H.page, motion, notes: notes || '' };
idx.recordings.push(entry); fs.writeFileSync(idxFile, JSON.stringify(idx, null, 1) + '\n');
console.log('added', file); console.log(execFileSync('node', [path.join(dir, 'replay-recording.mjs'), path.join(recDir, file)], { encoding: 'utf8' }).split('\n').filter(l => /Core vs page/.test(l)).join('\n'));
