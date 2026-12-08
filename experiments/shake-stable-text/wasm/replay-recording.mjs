// Replay a recording made with the page's Record button (paste it into a file).
// Feeds the raw sensor events through the WebAssembly core twice, once per algorithm ("new" and "v180"), with the settings from the
// recording header, and compares the core's outputs with the outputs the page recorded.
// Usage: node wasm/replay-recording.mjs recording.txt [--wasm path/to/stabilizer.wasm]
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const wi = args.indexOf('--wasm');
const file = args.find((a, i) => !a.startsWith('--') && (wi < 0 || i !== wi + 1));
const wasmPath = args.includes('--wasm') ? args[args.indexOf('--wasm') + 1] : path.join(dir, '../stabilizer.wasm');
if (!file) { console.error('usage: node wasm/replay-recording.mjs recording.txt'); process.exit(2); }

let text = file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)).toString('utf8') : fs.readFileSync(file, 'utf8');
// compressed variant
const gz = text.match(/SSTREC1-GZIP-BASE64-BEGIN\s*([\s\S]*?)\s*SSTREC1-GZIP-BASE64-END/);
if (gz) text = zlib.gunzipSync(Buffer.from(gz[1].replace(/\s+/g, ''), 'base64')).toString('utf8');
// tolerate chat quoting (leading "> ") and code fences
const lines = text.split(/\r?\n/).map(l => l.replace(/^\s*>\s?/, '').replace(/^```.*$/, '')).filter(l => l.trim() !== '');
const headerLine = lines.find(l => l.startsWith('# SSTREC1'));
if (!headerLine) { console.error('No "# SSTREC1" header found: is this a recording from the page?'); process.exit(2); }
const H = {};
for (const kv of headerLine.replace(/^# SSTREC1\s*/, '').split(/\s+/)) { const i = kv.indexOf('='); if (i > 0) H[kv.slice(0, i)] = kv.slice(i + 1); }
const num = (v, d = 0) => { const x = parseFloat(v); return isFinite(x) ? x : d; };

function section(name) {
  const a = lines.indexOf('[' + name + ']'); if (a < 0) return [];
  const out = [];
  for (let i = a + 1; i < lines.length; i++) { if (lines[i].startsWith('[')) break; if (lines[i].startsWith('#')) continue; out.push(lines[i].split(',')); }
  return out;
}
const ev = section('events').map(c => ({
  t: num(c[0]), ts: num(c[1]), interval: c[2] === '' ? null : num(c[2]), dt: num(c[3]) / 1000,
  ax: c[4] === '' ? null : num(c[4]), ay: c[5] === '' ? null : num(c[5]), az: c[6] === '' ? null : num(c[6]),
  gx: c[7] === '' ? null : num(c[7]), gy: c[8] === '' ? null : num(c[8]), gz: c[9] === '' ? null : num(c[9]),
  ra: c[10] === '' ? 0 : num(c[10]), angle: num(c[13])
}));
const fr = section('frames').map(c => ({
  t: num(c[0]), estR: num(c[1]), estU: num(c[2]), vR: num(c[3]), vU: num(c[4]), bR: num(c[5]), bU: num(c[6]),
  ox: num(c[7]), oy: num(c[8]), clamp: num(c[9]), still: num(c[10]), det: num(c[11]), n: num(c[12]), horizon: num(c[13]) / 1000, lim: c[14] || ''
}));
if (!ev.length || !fr.length) { console.error('Recording has no events or no frames.'); process.exit(2); }

// same axis mapping as the page: raw device axes -> screen right/up, with the iOS sign flip
const ua = (H.ua || '').replace(/_/g, ' ');
const isIOS = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && !/iPhone/.test(ua) && H.touch === '1');
const dirSign = H.direction === 'normal' ? 1 : H.direction === 'inv' ? -1 : (isIOS ? -1 : 1);
function toScreen(e) {
  let x, y;
  if (e.ax != null && e.ay != null) { x = e.ax; y = e.ay; }
  else if (e.gx != null && e.gy != null) { x = e.gx; y = e.gy; }   // fallback field: the core removes gravity as a slow bias
  else return null;
  const th = e.angle * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
  const ax = dirSign * x, ay = dirSign * y;
  return [ax * c - ay * s, ax * s + ay * c];
}
const pxmm = num(H.pxPerMm, 6), gain = num(H.gain, 1), ret = num(H.returnSec, 2), still = num(H.still, 0.03), drift = num(H.drift, 1), maxmm = num(H.maxmm, 8);
let lim = (H.limitsPx || '').split('/').map(Number); if (lim.length !== 4 || lim.some(v => !isFinite(v))) lim = [1e9, 1e9, 1e9, 1e9];

const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), { env: { abort() { throw new Error('abort'); } } });
const w = instance.exports;

// Events that were already queued in the page when Record was tapped are consumed by the first frame but are not in the events stream:
// if the page consumed more events than were recorded, put copies of the first event in front (a few ms of data, not a real sample).
let phantom = 0;
{ let cum = 0, a = 0; for (const f of fr) { cum += f.n; while (a < ev.length && ev[a].t <= f.t) a++; phantom = Math.max(phantom, cum - a); } }
const q = [];
const ph = { ...ev[0] };            // unknown content: fitted below
for (let i = 0; i < phantom; i++) q.push(ph);
q.push(...ev);
function replay(mode, maxFrames = Infinity) {
  w.reset();
  w.configure(gain, ret, still, drift, maxmm * pxmm, pxmm, H.roll === '1', H.font === '1');
  w.setLimits(lim[0], lim[1], lim[2], lim[3]);
  restore();
  w.setMode(mode);   // after restore: the snapshot carries the recorded mode
  let ei = 0, curLim = lim.join('/');
  const out = [];
  for (const f of fr.slice(0, maxFrames)) {
    if (f.lim && f.lim !== curLim) { const l = f.lim.split('/').map(Number); w.setLimits(l[0], l[1], l[2], l[3]); curLim = f.lim; }
    let n = 0;
    // the page consumed exactly f.n sensor events in this frame (events can wait in a queue until the next frame)
    while (n < f.n) {
      const e = q[Math.min(ei, q.length - 1)]; ei++; n++;
      const s = toScreen(e); if (!s) continue;
      w.step(s[0], s[1], e.ra, e.dt > 0 ? e.dt : 1 / 60);
    }
    w.predict(f.horizon);
    out.push({ t: f.t, estR: w.estRightMm(), estU: w.estUpMm(), vR: w.velRight(), vU: w.velUp(), bR: w.biasRight(), bU: w.biasUp(),
      ox: w.offsetX(), oy: w.offsetY(), clamp: w.clampFlagsOut(), still: w.isStill(), det: w.isIntent(), n });
  }
  return out;
}
const stateLine = lines.find(l => l.startsWith('# core state at the start'));
const snap = stateLine ? stateLine.slice(stateLine.indexOf(':') + 1).split(',').map(Number) : null;
function restore() { if (snap && w.stateSet) for (let i = 0; i < snap.length; i++) w.stateSet(i, snap[i]); }
// the unseen start event(s): fit their acceleration so the first 400 recorded frames (offsets and estimates) are matched (coordinate descent), then replay everything
const recMode = H.algo === 'v180' ? 1 : 0;
let fitNote = '';
const FIT_FRAMES = 400;   // the start of the recording: long enough to see past a sensor stall
if (phantom > 0) {
  const err = () => { const o = replay(recMode, FIT_FRAMES); let e = 0; o.forEach((r, i) => { e += (r.ox - fr[i].ox) ** 2 + (r.oy - fr[i].oy) ** 2 + 25 * ((r.estR - fr[i].estR) ** 2 + (r.estU - fr[i].estU) ** 2); }); return e; };
  let step = 2, best = err();
  for (let it = 0; it < 60 && step > 1e-3; it++) {
    let improved = false;
    for (const k of ['ax', 'ay']) for (const d of [step, -step]) { const old = ph[k]; ph[k] = old + d; const e = err(); if (e < best) { best = e; improved = true; } else ph[k] = old; }
    if (!improved) step /= 2;
  }
  fitNote = `(${phantom} sensor event(s) were already queued in the page when Record was tapped and are not in the file; their acceleration was fitted: ${ph.ax.toFixed(2)}, ${ph.ay.toFixed(2)} m/s^2)`;
}
const res = { new: replay(0), v180: replay(1) };
const recorded = H.algo === 'v180' ? 'v180' : 'new';


// statistics
const rms = a => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length));
const dur = (fr[fr.length - 1].t - fr[0].t) / 1000;
console.log(`Recording: ${ev.length} sensor events, ${fr.length} frames, ${dur.toFixed(1)} s. Recorded with algorithm "${recorded}". Header: px/mm ${pxmm} (${H.scaleSource}), max shift ${maxmm} mm, limits l/r/u/d ${lim.join('/')} px, gain ${gain}, wasm ${H.wasm || '?'}`);
console.log('');
console.log('algorithm | offset rms x / y (mm) | slow drift of offset (rms of 1 s average, mm) x / y | time offset in knee/limit zone x / y | move-detector fires | big-move time');
for (const name of ['new', 'v180']) {
  const o = res[name];
  const ox = o.map(r => r.ox / pxmm), oy = o.map(r => r.oy / pxmm);
  const slow = a => { const N = 30; return a.map((x, i) => { let s = 0, c = 0; for (let j = Math.max(0, i - N); j <= Math.min(a.length - 1, i + N); j++) { s += a[j]; c++; } return s / c; }); };
  const cx = o.filter(r => r.clamp & 1).length / o.length, cy = o.filter(r => r.clamp & 2).length / o.length;
  let fires = 0, prev = 0, bigT = 0;
  o.forEach((r, i) => { if (r.det && !prev) fires++; prev = r.det; if (r.det && i > 0) bigT += (r.t - o[i - 1].t) / 1000; });
  console.log(`${name.padEnd(9)} | ${rms(ox).toFixed(2)} / ${rms(oy).toFixed(2)}          | ${rms(slow(ox)).toFixed(2)} / ${rms(slow(oy)).toFixed(2)}                               | ${(100 * cx).toFixed(0)}% / ${(100 * cy).toFixed(0)}%                       | ${name === 'v180' ? 'n/a' : fires}                 | ${name === 'v180' ? 'n/a' : bigT.toFixed(1) + ' s'}`);
}
// does the core reproduce the page?
const o = res[recorded];
let maxOff = 0, sumOff = 0, maxEst = 0, nBad = 0, clampDiff = 0, detDiff = 0;
o.forEach((r, i) => {
  const f = fr[i];
  const d = Math.max(Math.abs(r.ox - f.ox), Math.abs(r.oy - f.oy));
  maxOff = Math.max(maxOff, d); sumOff += d * d; if (d > 0.5) nBad++;
  maxEst = Math.max(maxEst, Math.abs(r.estR - f.estR), Math.abs(r.estU - f.estU));
  if (r.clamp !== f.clamp) clampDiff++;
  if (r.det !== f.det) detDiff++;
});
console.log('');
console.log(`Core vs page (algorithm "${recorded}"): max |offset difference| ${maxOff.toFixed(2)} px, rms ${(Math.sqrt(sumOff / o.length)).toFixed(3)} px, frames over 0.5 px: ${nBad}/${o.length}; max |estimate difference| ${maxEst.toFixed(2)} mm; clamp-flag mismatches ${clampDiff}; detector-state mismatches ${detDiff}`);
const ok = maxOff <= 0.5;
if (fitNote) console.log(fitNote);
console.log(ok ? 'REPRODUCED: the core matches the recorded page output within 0.5 px.' : 'MISMATCH: the core does not reproduce the recorded page output (see numbers above).');

if (process.env.TRACE) {
  o.forEach((r, i) => { const f = fr[i]; if (Math.max(Math.abs(r.ox - f.ox), Math.abs(r.oy - f.oy)) > 0.5) console.log(r.t, 'core', r.ox.toFixed(2), r.oy.toFixed(2), 'n', r.n, '| page', f.ox, f.oy, 'n', f.n, 'h', f.horizon, 'det', r.det, f.det); });
}

if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify({ fr, res, pxmm, lim, q: q.map(e => ({ s: toScreen(e), ra: e.ra, dt: e.dt, t: e.t })), snap, mode: recMode, H, n: fr.map(f => f.n), hz: fr.map(f => f.horizon) }));
