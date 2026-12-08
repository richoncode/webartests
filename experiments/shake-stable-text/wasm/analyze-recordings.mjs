// Run the whole recording set (recordings/*.txt.gz, or the files given) through the current core and, optionally, an older build.
// For each recording: shake spectrum and size, sensor stalls, time pinned, and the residual text motion of v180 / new (before) / new (current)
// against the displacement integrated from the recorded accelerations (band above 0.7 Hz, acausal; a yardstick, not a physical ground truth).
// Usage: node wasm/analyze-recordings.mjs [--before old.wasm] [--json] [files...]
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const bi = args.indexOf('--before');
const pi = args.indexOf('--php');
const beforeWasm = bi >= 0 ? args[bi + 1] : null;
let files = args.filter((a, i) => !a.startsWith('--') && (bi < 0 || i !== bi + 1) && (pi < 0 || i !== pi + 1));
const recDir = path.join(dir, '../recordings');
if (!files.length) files = fs.readdirSync(recDir).filter(f => f.endsWith('.txt.gz')).sort().map(f => path.join(recDir, f));
const load = async f => (await WebAssembly.instantiate(fs.readFileSync(f), { env: { abort() { throw new Error('abort'); } } })).instance.exports;
const wasms = { cur: await load(path.join(dir, '../stabilizer.wasm')) };
// experiment: --php tau,order,lo_m,hi_m for the slow-drift guard of the current build
if (pi >= 0) { const v = args[pi + 1].split(',').map(Number); wasms.cur.tunePhp(v[0], v[1]); wasms.cur.tunePhpGate(v[2], v[3]); }
if (beforeWasm) wasms.before = await load(beforeWasm);

function dft(x, inv) { const N = x.length; return null; }
// band-limited displacement (mm) of an acceleration series sampled at 60 Hz: divide by -w^2 above fc, zero below (naive DFT, N is small)
function bandDisp(u, fc, fs = 60) {
  const N = u.length, mu = u.reduce((a, b) => a + b, 0) / N; const x = u.map(v => v - mu);
  const out = new Float64Array(N);
  const re = new Float64Array(N / 2 + 1), im = new Float64Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) { let a = 0, b = 0; for (let n = 0; n < N; n++) { const th = 2 * Math.PI * k * n / N; a += x[n] * Math.cos(th); b -= x[n] * Math.sin(th); } re[k] = a; im[k] = b; }
  for (let k = 1; k <= N / 2; k++) {
    const f = k * fs / N; if (f < fc) continue; const w2 = (2 * Math.PI * f) ** 2, sc = (k === N / 2 ? 1 : 2) / N;
    const a = -re[k] / w2, b = -im[k] / w2;
    for (let n = 0; n < N; n++) { const th = 2 * Math.PI * k * n / N; out[n] += sc * (a * Math.cos(th) - b * Math.sin(th)); }
  }
  return Array.from(out, v => v * 1000);
}
const rms = a => { const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
const interp = (ts, vs, t) => { let lo = 0, hi = ts.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m; } const u = (t - ts[lo]) / ((ts[hi] - ts[lo]) || 1); return vs[lo] + (vs[hi] - vs[lo]) * Math.min(1, Math.max(0, u)); };

function replay(w, D, mode) {
  const px = D.pxmm, H = D.H, num = (v, d) => { const x = parseFloat(v); return isFinite(x) ? x : d; };
  w.reset(); w.configure(num(H.gain, 1), num(H.returnSec, 2), num(H.still, 0.03), num(H.drift, 1), num(H.maxmm, 8) * px, px, H.roll === '1', H.font === '1');
  w.setLimits(D.lim[0], D.lim[1], D.lim[2], D.lim[3]);
  if (D.snap && w.stateSet) D.snap.forEach((v, i) => { if (i < w.stateCount()) w.stateSet(i, v); });
  w.setMode(mode);
  let ei = 0, cur = D.lim.join('/'); const o = [];
  for (let k = 0; k < D.n.length; k++) {
    const f = D.fr[k]; if (f.lim && f.lim !== cur) { const l = f.lim.split('/').map(Number); w.setLimits(l[0], l[1], l[2], l[3]); cur = f.lim; }
    for (let j = 0; j < D.n[k]; j++) { const e = D.q[Math.min(ei++, D.q.length - 1)]; if (e.s) w.step(e.s[0], e.s[1], e.ra, e.dt > 0 ? e.dt : 1 / 60); }
    w.predict(D.hz[k]);
    o.push({ t: f.t, ox: w.offsetX(), oy: w.offsetY(), det: w.isIntent() ? 1 : 0, dn: w.dbgCount ? w.dbgCount() : 0 });
  }
  return o;
}

const rows = [], report = [];
for (const file of files) {
  const tmp = path.join(os.tmpdir(), 'sst-' + process.pid + '-' + path.basename(file) + '.json');
  const log = execFileSync('node', [path.join(dir, 'replay-recording.mjs'), file], { encoding: 'utf8', env: { ...process.env, DUMP: tmp } });
  const D = JSON.parse(fs.readFileSync(tmp, 'utf8')); fs.unlinkSync(tmp);
  const repro = /REPRODUCED/.test(log);
  const px = D.pxmm, cap = 8 * px, name = path.basename(file).replace(/\.txt\.gz$/, '');
  // events, stalls, analysis window (after the last stall over 1 s, plus 0.5 s)
  const ev = D.q.slice(D.q.length - D.n.reduce((a, b) => a + b, 0) > 0 ? 0 : 0).filter(e => e.s);
  const t = ev.map(e => e.t), gaps = []; for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] > 300) gaps.push([t[i - 1], t[i] - t[i - 1]]);
  const t0 = (gaps.filter(g => g[1] > 1000).pop() || [t[0] - 500, 0]); const winStart = (t0[0] + t0[1] + 500) / 1000;
  const T = [], N = Math.floor((t[t.length - 1] / 1000 - 0.2 - winStart) * 60);
  for (let i = 0; i < N; i++) T.push(winStart + i / 60);
  const col = k => ev.map(e => e.s[k]);
  const ax = T.map(tt => interp(t.map(x => x / 1000), col(0), tt)), ay = T.map(tt => interp(t.map(x => x / 1000), col(1), tt));
  const dx = bandDisp(ax, 0.7), dy = bandDisp(ay, 0.7);       // right / up, mm
  const sx2 = bandDisp(ax, 2), sy2 = bandDisp(ay, 2);          // shake band only (above 2 Hz)
  // spectrum of the x/y acceleration: share of energy at 3-6 Hz and the dominant frequency
  const spec = u => { const M = u.length, m = u.reduce((a, b) => a + b, 0) / M; let tot = 0, b36 = 0, best = 0, bf = 0;
    for (let k = 1; k <= M / 2; k++) { let a = 0, b = 0; for (let n = 0; n < M; n++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / M), th = 2 * Math.PI * k * n / M; a += (u[n] - m) * w * Math.cos(th); b += (u[n] - m) * w * Math.sin(th); }
      const p = a * a + b * b, f = k * 60 / M; tot += p; if (f >= 3 && f < 6) b36 += p; if (p > best) { best = p; bf = f; } } return { share: 100 * b36 / tot, f: bf, rms: rms(u) }; };
  const sx = spec(ax), sy = spec(ay);
  const info = { name, repro, events: ev.length, stalls: gaps.map(g => `${(g[0] / 1000).toFixed(1)}s +${(g[1] / 1000).toFixed(1)}s`).join(', ') || 'none', dur: D.fr[D.fr.length - 1].t / 1000,
    accRms: [sx.rms, sy.rms], f36: [sx.share, sy.share], domHz: [sx.f, sy.f], truthRms: [rms(dx), rms(dy)], shakeBandRms: [rms(sx2), rms(sy2)], shakeAxisMm: Math.max(rms(dx), rms(dy)) };
  const variants = [['v180 (current)', wasms.cur, 1], ['new (current)', wasms.cur, 0]]; if (wasms.before) variants.unshift(['new (before)', wasms.before, 0]), variants.unshift(['v180 (before)', wasms.before, 1]);
  const res = [];
  for (const [vn, w, mode] of variants) {
    const o = replay(w, D, mode), ts = o.map(r => r.t / 1000);
    const wx = [], wy = [], wx2 = [], wy2 = []; let pinY = 0, pinX = 0, zy = 0, n = 0;
    T.forEach((tt, i) => { const ox = interp(ts, o.map(r => r.ox), tt), oy = interp(ts, o.map(r => r.oy), tt); wx.push(dx[i] * px + ox); wy.push(-dy[i] * px + oy); wx2.push(sx2[i] * px + ox); wy2.push(-sy2[i] * px + oy); n++; if (Math.abs(oy) >= 0.97 * cap) pinY++; if (Math.abs(ox) >= Math.min(cap, D.lim[0]) * 0.97) pinX++; if (Math.abs(oy) > 0.6 * cap) zy++; });
    const fires = (() => { let c = 0, p = 0; for (const r of o) { if (r.det && !p) c++; p = r.det; } return c; })();
    res.push({ variant: vn, residX: 100 * rms(wx) / (rms(dx) * px), residY: 100 * rms(wy) / (rms(dy) * px), res2X: 100 * rms(wx2) / (rms(sx2) * px), res2Y: 100 * rms(wy2) / (rms(sy2) * px), pinY: 100 * pinY / n, pinX: 100 * pinX / n, yOver60: 100 * zy / n, fires: mode ? null : fires });
  }
  report.push({ ...info, res });
}
if (args.includes('--json')) { console.log(JSON.stringify(report, null, 1)); process.exit(0); }
for (const r of report) {
  console.log(`\n${r.name}: ${r.dur.toFixed(1)} s, ${r.events} events, replay ${r.repro ? 'REPRODUCED' : 'MISMATCH'}; sensor stalls: ${r.stalls}`);
  console.log(`  accel rms x/y ${r.accRms.map(v => v.toFixed(2)).join(' / ')} m/s2; ${r.f36.map(v => v.toFixed(0)).join(' / ')}% of energy at 3-6 Hz; dominant ${r.domHz.map(v => v.toFixed(1)).join(' / ')} Hz; motion size (rms, >0.7 Hz) x/y ${r.truthRms.map(v => v.toFixed(1)).join(' / ')} mm, of which above 2 Hz ${r.shakeBandRms.map(v => v.toFixed(1)).join(' / ')} mm`);
  console.log('  variant         | residual x / y vs motion >0.7 Hz | vs shake band >2 Hz | y pinned at cap | x pinned at frame limit | y over 60% of cap | detector fires');
  for (const v of r.res) console.log(`  ${v.variant.padEnd(15)} | ${v.residX.toFixed(0).padStart(5)}% / ${v.residY.toFixed(0).padStart(4)}%                 | ${v.res2X.toFixed(0).padStart(5)}% / ${v.res2Y.toFixed(0).padStart(4)}%       | ${v.pinY.toFixed(0).padStart(3)}%            | ${v.pinX.toFixed(0).padStart(3)}%                     | ${v.yOver60.toFixed(0).padStart(3)}%              | ${v.fires == null ? 'n/a' : v.fires}`);
}
