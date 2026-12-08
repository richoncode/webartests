// Headless test of the physical-units core. Run: node wasm/stabilizer.test.mjs
// Known synthetic device displacement -> accelerometer samples (with bias + noise) -> core -> text world position.
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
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
console.log('ok');
