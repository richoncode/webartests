// Headless test of the physical-units core. Run: node wasm/stabilizer.test.mjs
// Known synthetic device displacement -> accelerometer samples (with bias + noise) -> core -> text world position.
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { makeShake } from './vigorous.mjs';
const dir = path.dirname(fileURLToPath(import.meta.url));
const { instance } = await WebAssembly.instantiate(fs.readFileSync(path.join(dir, '../stabilizer.wasm')), { env: { abort() { throw new Error('abort'); } } });
const w = instance.exports;
const TAU = 2 * Math.PI, dt = 1 / 60, PXMM = 6.0;
const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
let seed = 12345; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(TAU * rnd());
function cfg(o = {}) { w.reset(); w.configure(o.gain ?? 1, o.ret ?? 2.0, o.still ?? 0.03, o.bias ?? 1.0, o.maxPx ?? 80, PXMM, false, false); }
const smooth = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * x * (x * (6 * x - 15) + 10));   // smooth start (no kinks in the second derivative)

// Text world-space residual = device displacement (px) + text offset (px), as % of device motion (RMS, mean removed),
// measured in steady state (10 s after the shake starts); the first few seconds are reported separately as "settling".
// latency: seconds between the sample and the moment its frame is visible; horizon: prediction passed to predict().
function run(f, { ampMm = 2, latency = 0, horizon = 0, bias = 0.03, noise = 0.005, restSec = 1, ramp = 0.3, window = 'steady' } = {}) {
  cfg(); seed = 777;
  const N = Math.round((restSec + 16) / dt), res = [], dev = [];
  const A = ampMm / 1000, om = TAU * f;
  const pos = t => (t < restSec ? 0 : A * smooth((t - restSec) / ramp) * Math.sin(om * (t - restSec)));
  const acc = t => { const h = 1e-4; return (pos(t + h) - 2 * pos(t) + pos(t - h)) / (h * h); };
  const lo = window === 'steady' ? restSec + 10 : restSec + 1.5, hi = window === 'steady' ? 1e9 : restSec + 4;
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    w.step(acc(t) + bias + noise * gauss(), noise * gauss() - bias, 0, dt);
    w.predict(horizon);
    const d = pos(t + latency) * 1000 * PXMM;               // device position when this frame is actually visible
    if (t > lo && t < hi) { dev.push(d); res.push(d + w.offsetX()); }
  }
  const rms = a => { const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
  return { pct: 100 * rms(res) / rms(dev) };
}

const fmt = x => (x.toFixed(0) + '%').padStart(5);
const FREQ = [1, 2, 3, 4, 5, 6, 8];
const rows = [];
console.log('Residual motion of the text in world space, % of device motion (2 mm swing, 60 Hz samples, accel offset 0.03 m/s2, steady state)');
console.log('freq | ideal sensor | noise 0.005 | noise 0.02 | +25 ms latency, no predict | +25 ms latency, predict 25 ms | settling 1.5-4 s after start (noise 0.005)');
for (const f of FREQ) {
  const r = { f, ideal: run(f, { noise: 0 }).pct, n1: run(f).pct, n2: run(f, { noise: 0.02 }).pct,
    lat: run(f, { latency: 0.025 }).pct, pred: run(f, { latency: 0.025, horizon: 0.025 }).pct, settle: run(f, { window: 'settle' }).pct };
  rows.push(r);
  console.log(String(f).padStart(2) + ' Hz |   ' + fmt(r.ideal) + '      |  ' + fmt(r.n1) + '     | ' + fmt(r.n2) + '     |   ' + fmt(r.lat) + '                   |   ' + fmt(r.pred) + '                       |   ' + fmt(r.settle));
}
console.log('(Off = 100% by definition.)');
for (const r of rows) if (r.f >= 3 && r.f <= 8) assert(r.ideal < 15, r.f + ' Hz: noise-free residual must be under 15% (got ' + r.ideal.toFixed(1) + ')');
for (const r of rows) if (r.f >= 2 && r.f <= 8) assert(r.n1 < 30, r.f + ' Hz: residual with 0.005 m/s2 noise must be under 30% (got ' + r.n1.toFixed(1) + ')');
for (const r of rows) if (r.f >= 4 && r.f <= 8) assert(r.pred < r.lat, r.f + ' Hz: prediction must help when there is latency');

// Held still with bias and noise for 120 s: text must not wander
{
  cfg(); seed = 5; let m = 0;
  for (let i = 0; i < 7200; i++) { w.step(0.12 + 0.01 * gauss(), -0.08 + 0.01 * gauss(), 0, dt); w.predict(0.02); m = Math.max(m, Math.abs(w.offsetX()), Math.abs(w.offsetY())); }
  console.log('held still 120 s with bias + 0.01 noise: max offset ' + m.toFixed(2) + ' px');
  assert(m < 1.5, 'must not drift while held still');
}
// A sudden constant acceleration (car braking, tilt leaking gravity) while shaking: shift is bounded by the limit and recovers
{
  cfg({ maxPx: 48 }); seed = 9; let m = 0, tail = 0; const f = 4, A = 0.002;
  for (let i = 0; i < 60 * 30; i++) {
    const t = i * dt, a = -A * (TAU * f) ** 2 * Math.sin(TAU * f * t) * Math.min(1, t / 2) + (t > 10 && t < 14 ? 0.3 : 0) + 0.005 * gauss();
    w.step(a, 0, 0, dt); w.predict(0); if (t > 10 && t < 14) m = Math.max(m, Math.abs(w.offsetX())); if (t > 27) tail = Math.max(tail, Math.abs(w.offsetX()));
  }
  const swing = A * 1000 * PXMM;
  console.log('0.3 m/s2 constant push for 4 s mid-shake: max shift ' + m.toFixed(1) + ' px (limit 48; true shake swing ' + swing.toFixed(1) + ' px); 13 s after it ends: ' + tail.toFixed(1) + ' px');
  assert(m <= 48.0001, 'must respect the limit');
  assert(tail < 1.5 * swing, 'must recover after the push ends');
  console.log('(sustained pushes are not supported: the text is bounded by the limit and needs several seconds to recover)');
}
// Returns to center after the shake stops
{
  cfg(); for (let i = 0; i < 300; i++) w.step(-0.002 * (TAU * 3) ** 2 * Math.sin(TAU * 3 * i * dt), 0, 0, dt);
  for (let i = 0; i < 60 * 10; i++) w.step(0, 0, 0, dt);
  w.predict(0); assert(Math.abs(w.offsetX()) < 0.2 && w.isStill() === 1, 'must return to rest');
}
// Direction and units: device displacement P (mm) right -> text offset about -6 px per mm (6 px/mm scale), i.e. gain 1.0 = exactly -displacement
{
  cfg(); const A = 0.002, om = TAU * 5; let sp = 0, so = 0;
  for (let i = 0; i < 60 * 12; i++) {
    const t = i * dt, P = A * smooth(t / 1) * Math.sin(om * t), h = 1e-4, Pf = s => A * smooth(s / 1) * Math.sin(om * s);
    w.step((Pf(t + h) - 2 * Pf(t) + Pf(t - h)) / (h * h), 0, 0, dt); w.predict(0);
    if (t > 6) { sp += P * 1000 * P * 1000; so += w.offsetX() * P * 1000; }
  }
  const slope = so / sp;
  console.log('text offset per mm of device movement to the right: ' + slope.toFixed(2) + ' px/mm (exact cancellation at 6 px/mm = -6.00)');
  assert(slope < -5.2 && slope > -6.3, 'direction/unit check');
  // up/down: device moves up -> text moves down (positive y)
  cfg(); let so2 = 0, sp2 = 0;
  for (let i = 0; i < 60 * 12; i++) {
    const t = i * dt, Pf = s => A * smooth(s / 1) * Math.sin(om * s), h = 1e-4, P = Pf(t);
    w.step(0, (Pf(t + h) - 2 * Pf(t) + Pf(t - h)) / (h * h), 0, dt); w.predict(0);
    if (t > 6) { sp2 += P * 1000 * P * 1000; so2 += w.offsetY() * P * 1000; }
  }
  assert(so2 / sp2 > 5.2 && so2 / sp2 < 6.3, 'vertical direction/unit check (device up -> text down)');
}
// Gain: 0.5 halves the shift
{
  const amp = g => { cfg({ gain: g }); let m = 0; const A = 0.002, om = TAU * 4;
    for (let i = 0; i < 60 * 8; i++) { const t = i * dt, Pf = s => A * smooth(s / 1) * Math.sin(om * s), h = 1e-4;
      w.step((Pf(t + h) - 2 * Pf(t) + Pf(t - h)) / (h * h), 0, 0, dt); w.predict(0); if (t > 5) m = Math.max(m, Math.abs(w.offsetX())); } return m; };
  const r = amp(0.5) / amp(1.0); assert(r > 0.45 && r < 0.55, 'gain 0.5 must halve the shift (got ' + r.toFixed(2) + ')');
}
// Clamp
{
  cfg({ maxPx: 40 }); let m = 0;
  for (let i = 0; i < 600; i++) { w.step(30 * Math.sin(TAU * 2 * i * dt), 0, 0, dt); w.predict(0); m = Math.max(m, Math.abs(w.offsetX())); }
  assert(m <= 40.0001, 'offset must be limited'); console.log('limit ok, max ' + m.toFixed(1));
}

// ---- big moves, slow pushes, edge limits (intentional-motion handling) ----
const mj = s => (s <= 0 ? 0 : s >= 1 ? 1 : 10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5);   // minimum-jerk move profile (0 -> 1)
function move(D, T, { noise = 0.005, bias = 0.03, secAfter = 5, lim = 28, h = 0 } = {}) {
  cfg({ maxPx: 1000 }); w.setLimits(lim, lim, lim, lim); seed = 31;
  const t0 = 2, P = t => D * mj((t - t0) / T), out = [];
  for (let i = 0; i < 60 * (t0 + T + secAfter); i++) {
    const t = i * dt, e = 1e-4;
    w.step((P(t + e) - 2 * P(t) + P(t - e)) / (e * e) + bias + noise * gauss(), noise * gauss() - bias, 0, dt); w.predict(h);
    out.push({ t, o: w.offsetX() / PXMM });
  }
  return { out, t0, T };
}
{   // 1. single 5 cm move in 0.4 s, then stop
  const { out, t0, T } = move(0.05, 0.4); let first = 0, cross = 0, mn = 0, mx = 0;
  for (const q of out) { mn = Math.min(mn, q.o); mx = Math.max(mx, q.o);
    if (!first && Math.abs(q.o) > 0.3) first = Math.sign(q.o); else if (first && Math.sign(q.o) === -first && Math.abs(q.o) > 0.1) cross = Math.max(cross, Math.abs(q.o)); }
  const back = out.filter(q => q.t > t0 + T + 1.5).reduce((m, q) => Math.max(m, Math.abs(q.o)), 0);
  console.log('5 cm move in 0.4 s: offset ' + mn.toFixed(1) + '..' + mx.toFixed(1) + ' mm, opposite-side excursion ' + cross.toFixed(2) + ' mm, |offset| after 1.5 s ' + back.toFixed(2) + ' mm');
  assert(cross === 0, 'must not cross to the other side after a big move'); assert(back < 0.5, 'must be back under 0.5 mm within 1.5 s');
  assert(mn > -5, 'must stay inside the 28 px (4.7 mm) margin');
}
{   // 2. slow 20 cm push over 3 s: text stays near center, never reaches the limit
  const { out } = move(0.20, 3); const m = out.reduce((a, q) => Math.max(a, Math.abs(q.o)), 0);
  console.log('20 cm push over 3 s: max |offset| ' + m.toFixed(1) + ' mm (limit 4.7 mm)'); assert(m < 3.5, 'slow push must stay near center');
}
{   // envelope: peak opposite-side rebound for other sizes/durations (information; bounded by the margin)
  let worst = 0, where = '';
  for (const D of [0.02, 0.05, 0.1, 0.2]) for (const T of [0.25, 0.4, 0.7, 1, 1.5, 2.5]) {
    const { out } = move(D, T, { secAfter: 4 }); let first = 0, c = 0;
    for (const q of out) { if (!first && Math.abs(q.o) > 0.3) first = Math.sign(q.o); else if (first && Math.sign(q.o) === -first) c = Math.max(c, Math.abs(q.o)); }
    if (c > worst) { worst = c; where = D * 100 + ' cm / ' + T + ' s'; } }
  console.log('worst opposite-side rebound over 2-20 cm, 0.25-2.5 s moves: ' + worst.toFixed(1) + ' mm (' + where + '); bounded by the margin'); assert(worst <= 4.71, 'rebound must stay inside the margin');
}
{   // 3. 4 Hz shake still compensated: compare with the table above (4 Hz, noise 0.005, predict 25 ms)
  const r = run(4, { latency: 0.025, horizon: 0.025 }); console.log('4 Hz shake, 2 mm, latency 25 ms + predict 25 ms: residual ' + r.pct.toFixed(0) + '%'); assert(r.pct < 30, '4 Hz shake must still be compensated');
}
{   // 4. clamp at an extreme input, each direction has its own limit
  cfg({ maxPx: 1000 }); w.setLimits(10, 30, 20, 40); let mnx = 0, mxx = 0, mny = 0, mxy = 0;
  for (let i = 0; i < 60 * 8; i++) { const t = i * dt, a = 40 * Math.sin(TAU * 1.2 * t); w.step(a, 0.7 * a, 0, dt); w.predict(0.02);
    mnx = Math.min(mnx, w.offsetX()); mxx = Math.max(mxx, w.offsetX()); mny = Math.min(mny, w.offsetY()); mxy = Math.max(mxy, w.offsetY()); }
  console.log('extreme input, limits left 10 / right 30 / up 20 / down 40 px: x ' + mnx.toFixed(1) + '..' + mxx.toFixed(1) + ', y ' + mny.toFixed(1) + '..' + mxy.toFixed(1));
  assert(mnx >= -10.0001 && mxx <= 30.0001 && mny >= -20.0001 && mxy <= 40.0001, 'offset must stay inside each limit');
}

// ---- vigorous, irregular hand shake (3-6 Hz, 2-6 m/s2 peaks, slight sway): the move detector must not fire; new must not be worse than v180 ----
{
  const PX = 5.92, hp = a => { const N = 30; return a.map((x, i) => { let s = 0, c = 0; for (let j = Math.max(0, i - N); j <= Math.min(a.length - 1, i + N); j++) { s += a[j]; c++; } return x - s / c; }); };
  const rmm = a => { const mu = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - mu) ** 2, 0) / a.length); };
  function vig(seed, mode, { lim = 1e9, capMm = 1000, lat = 0, hor = 0 } = {}) {
    const sh = makeShake(seed); let s2 = seed * 7 + 1; const r2 = () => { s2 = (s2 * 1664525 + 1013904223) >>> 0; return s2 / 4294967296; };
    const g2 = () => Math.sqrt(-2 * Math.log(r2() + 1e-12)) * Math.cos(TAU * r2());
    w.reset(); w.configure(1, 2, 0.03, 1, capMm * PX, PX, false, false); w.setLimits(lim, lim, lim, lim); w.setMode(mode);
    const D = [], O = []; let inBig = 0, n = 0;
    for (let i = 0; i < 60 * 18; i++) { const t = i * dt; w.step(sh.acc(t) + 0.03 + 0.005 * g2(), 0.005 * g2() - 0.03, 0, dt); w.predict(hor);
      if (t > 3) { D.push(sh.pos(t + lat) * 1000 * PX); O.push(w.offsetX()); n++; if (w.isIntent()) inBig++; } }
    const Wd = D.map((d, i) => d + O[i]);
    return { total: 100 * rmm(Wd) / rmm(D), band: 100 * rmm(hp(Wd)) / rmm(hp(D)), fires: w.dbgCount(), veto: w.vetoCount(), inBig: 100 * inBig / n };
  }
  const avg = (o, mode) => { const a = []; for (let sd = 1; sd <= 24; sd++) a.push(vig(sd, mode, o)); const m = k => a.reduce((s, x) => s + x[k], 0) / a.length;
    return { total: m('total'), band: m('band'), fires: a.reduce((s, x) => s + x.fires, 0), inBig: Math.max(...a.map(x => x.inBig)), worstTotal: Math.max(...a.map(x => x.total)) }; };
  console.log('vigorous irregular shake (3-6 Hz, 2-6 m/s2 peaks, sway), mean of 24 seeds. residual = text motion in the world as % of device motion; band = above ~1 Hz only');
  for (const [name, o] of [['page-like limits (26 px margin, 8 mm cap)', { lim: 26, capMm: 8 }], ['page-like limits + 27 ms latency + 27 ms look-ahead', { lim: 26, capMm: 8, lat: 0.027, hor: 0.027 }], ['no limits', {}], ['no limits, 25 ms latency + 25 ms look-ahead', { lat: 0.025, hor: 0.025 }]]) {
    const a = avg(o, 1), b = avg(o, 0);
    console.log('  ' + name.padEnd(46) + ' v180: total ' + a.total.toFixed(0) + '% band ' + a.band.toFixed(0) + '%  |  new: total ' + b.total.toFixed(0) + '% band ' + b.band.toFixed(0) + '%, detector fired ' + b.fires + '×, big-move state ' + b.inBig.toFixed(1) + '% of the time');
    assert(b.fires === 0 && b.inBig === 0, 'the move detector must not fire on a vigorous shake (' + name + ')');
    assert(b.total <= a.total, 'new must not be worse than v180 on a vigorous shake: total ' + b.total.toFixed(0) + ' vs ' + a.total.toFixed(0) + ' (' + name + ')');
    if (o.lim) assert(b.band <= a.band, 'new must not be worse than v180 in the shake band with page limits (' + name + ')');
  }
  // other kinds of vigorous shake: still no firing for 3-8 Hz; very low-frequency large swings (1.5-3 Hz) are allowed to count as moves
  for (const [name, o] of [['2-6 Hz shake', { fLo: 2, fHi: 6 }], ['4-8 Hz, 4-8 m/s2', { fLo: 4, fHi: 8, aLo: 4, aHi: 8 }], ['3-6 Hz, 6-9 m/s2', { aLo: 6, aHi: 9 }]]) {
    let fires = 0, n = 0, big = 0; for (let sd = 1; sd <= 6; sd++) { const sh = makeShake(sd, o); w.reset(); w.configure(1, 2, 0.03, 1, 8 * PX, PX, false, false); w.setLimits(26, 26, 26, 26); w.setMode(0);
      for (let i = 0; i < 60 * 18; i++) { const t = i * dt; w.step(sh.acc(t) + 0.03, -0.03, 0, dt); w.predict(0); if (t > 1) { n++; if (w.isIntent()) big++; } } fires += w.dbgCount(); }
    console.log('  detector on ' + name + ': fired ' + fires + '× in 6×18 s, big-move state ' + (100 * big / n).toFixed(1) + '% of the time');
    if (!o.fLo || o.fLo >= 3) assert(fires === 0, 'detector must not fire on ' + name); else assert(100 * big / n < 5, 'detector must be quiet on ' + name);
  }
}
console.log('ok');
