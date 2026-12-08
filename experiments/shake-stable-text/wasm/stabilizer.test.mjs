// Headless check of the WebAssembly core. Run from this folder: node wasm/stabilizer.test.mjs
import fs from 'fs';
import assert from 'assert';
const bytes = fs.readFileSync(new URL('../stabilizer.wasm', import.meta.url));
const mod = await WebAssembly.compile(bytes);
const mk = (gain, cut, thr, ret, maxPx = 60) => {
  const w = new WebAssembly.Instance(mod).exports;
  w.configure(gain, cut, thr, ret, maxPx, 9000, true, false); w.reset(); return w;
};
const TAU = 2 * Math.PI, dt = 1 / 60;

// 1) 4 Hz, 2.2 mm vibration: the delayed offset cancels most of the motion (RMS, px)
{
  const w = mk(1, 0.5, 0.0, 1.0); const D = [], O = [];
  const L = Math.round(0.033 / dt);
  for (let i = 0; i < 1800; i++) {
    const t = i * dt, A = 0.0022;
    w.step(-A * (TAU * 4) ** 2 * Math.sin(TAU * 4 * t), 0, 0, dt);
    D.push(A * 9000 * Math.sin(TAU * 4 * t)); O.push(w.offsetX());
  }
  let sd = 0, st = 0, n = 0;
  for (let i = 900; i < 1800; i++) { const t = D[i] + O[i - L]; sd += D[i] ** 2; st += t * t; n++; }
  const dev = Math.sqrt(sd / n), res = Math.sqrt(st / n);
  console.log(`device ${dev.toFixed(1)} px RMS, text after correction ${res.toFixed(1)} px RMS`);
  assert(res < dev * 0.4, 'expected at least 60% reduction');
}
// 2) below the threshold: no offset; after shaking stops: returns to center
{
  const w = mk(1, 0.5, 0.15, 1.0);
  for (let i = 0; i < 300; i++) w.step(0.1 * Math.sin(i * 0.7), 0.1 * Math.cos(i * 0.3), 0, dt);
  assert(Math.abs(w.offsetX()) < 0.01, 'noise below threshold must not move text');
  for (let i = 0; i < 300; i++) w.step(2 * Math.sin(TAU * 4 * i * dt), 0, 0, dt);
  assert(w.gateActive() > 0.9);
  for (let i = 0; i < 600; i++) w.step(0, 0, 0, dt);
  assert(Math.abs(w.offsetX()) < 0.05 && w.gateActive() < 0.05, 'must return to rest');
}
// 3) clamp
{
  const w = mk(5, 0.5, 0.0, 1.0, 40); let m = 0;
  for (let i = 0; i < 600; i++) { w.step(8 * Math.sin(TAU * 2 * i * dt), 0, 0, dt); m = Math.max(m, Math.abs(w.offsetX())); }
  assert(m <= 40.0001, 'offset must be clamped'); console.log('max offset', m.toFixed(1));
}
console.log('ok');
