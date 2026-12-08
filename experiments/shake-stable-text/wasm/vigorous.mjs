// Shared generator: realistic vigorous hand shake along one screen axis. Used by the tests and the analysis.
// Irregular frequency (random walk in 3-6 Hz), peak acceleration wandering between 2 and 6 m/s^2, slight drift (hand sway: 0.3 Hz 3 mm + 0.1 Hz 5 mm).
export function makeShake(seed0 = 1, { fLo = 3, fHi = 6, aLo = 2, aHi = 6, swayMm = 1, sec = 20, dt = 1e-3 } = {}) {
  let seed = seed0 >>> 0; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const N = Math.round(sec / dt) + 200, x = new Float64Array(N);
  let f = (fLo + fHi) / 2, ph = 0, am = (aLo + aHi) / 2, fT = (fLo + fHi) / 2, aT = am, tNext = 0;
  const ramp = t => { const u = Math.min(1, Math.max(0, t / 1.5)); return u * u * (3 - 2 * u); };
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    if (t >= tNext) { fT = fLo + (fHi - fLo) * rnd(); aT = aLo + (aHi - aLo) * rnd(); tNext = t + 0.4 + 0.8 * rnd(); }   // new target every 0.4-1.2 s
    f += (fT - f) * (1 - Math.exp(-dt / 0.25)); am += (aT - am) * (1 - Math.exp(-dt / 0.3));
    ph += 2 * Math.PI * f * dt;
    const A = am / (2 * Math.PI * f) ** 2;                      // metres: peak accel = A w^2
    x[i] = ramp(t) * (A * Math.sin(ph) + swayMm * (0.003 * Math.sin(2 * Math.PI * 0.3 * t + 1) + 0.005 * Math.sin(2 * Math.PI * 0.1 * t + 2)));
  }
  const pos = t => { const i = Math.min(N - 2, Math.max(0, Math.round(t / dt))); return x[i]; };
  const acc = t => { const i = Math.min(N - 3, Math.max(2, Math.round(t / dt))); return (x[i + 2] - 2 * x[i] + x[i - 2]) / (4 * dt * dt); };
  return { pos, acc, sec };
}
