// Shake stabilizer core (AssemblyScript -> WebAssembly), physical-units version.
//
// Idea from US 9,990,003 B2 ("Motion effect reduction for displays and touch input"):
// integrate accelerometer data to a device displacement, shift the rendered content the
// opposite way, compensate less than fully if wanted (dampening factor), use a motion
// threshold, and return to a rest state. This file is a plain physical estimator:
//
//   gravity-free acceleration (m/s^2, screen frame)  --bias-->  double integration  -->  metres
//   metres * 1000 * (CSS px per mm)  -->  px;  text shift = -gain * displacement (gain 1.0 = exact)
//
// Drift control is kept small and physically motivated:
//   1. zero-velocity update: when the short-term spread of the acceleration is below a threshold
//      (the phone is being held still) velocity is pulled to 0, the position recenters within
//      about 0.3 s, and the sensor bias is re-learned;
//   2. a bias tracker and a velocity leak while moving (1 s drift time, corner 0.16 Hz each): they
//      remove the constant part of the acceleration (sensor offset, gravity leaking in when the phone
//      tilts) and any wrong integration constant. A constant error b in acceleration would otherwise
//      drift the position by b*t^2/2, which is what limits plain double integration;
//   3. a leaky position integrator (return-to-center time constant, 2 s by default, corner 0.08 Hz).
//   Together they leave the amplitude of a 4 Hz shake within about 3% and shift its phase by about
//   6 degrees (about 11 degrees at 2 Hz). Sensor noise passes through the integrators too, which is
//   the main remaining error; the tests report the residual that results.
// There is no high-pass at 0.5-1 Hz on the acceleration or the velocity any more.
//
// Axes: "right" and "up" are in screen space (JS rotates device axes into screen axes first).
// Units: acceleration m/s^2, time s, displacement m, angles deg.

let gain: f64 = 1.0;
let returnSec: f64 = 2.0;
let stillThr: f64 = 0.03;      // m/s^2: spread of acceleration below which the phone counts as held still
let biasTau: f64 = 1.0;        // s: drift time: bias tracker + velocity leak while moving
let maxPx: f64 = 80.0;
let pxPerMm: f64 = 6.0;
let maxRollDeg: f64 = 5.0;
let zuptTau: f64 = 0.1;        // s: how fast velocity is pulled to 0 while the phone is held still
let rollOn: bool = false;
let fontOn: bool = false;

let m0: f64 = 0, m1: f64 = 0;      // short-term mean of the raw acceleration (0.3 s)
let var2: f64 = 0;                 // short-term mean-square deviation about that mean (both axes)
let b0: f64 = 0, b1: f64 = 0;      // bias estimate (gravity residue + sensor offset)
let a0: f64 = 0, a1: f64 = 0;      // current bias-corrected acceleration
let pa0: f64 = 0, pa1: f64 = 0;    // previous bias-corrected acceleration (trapezoid rule)
let v0: f64 = 0, v1: f64 = 0;      // velocity m/s
let p0: f64 = 0, p1: f64 = 0;      // displacement m (leaky)
let primed: bool = false;
let age: f64 = 0;
let still: bool = true;
let stillFor: f64 = 0;
let active: f64 = 0;               // smoothed 0..1 "moving" flag (only used for the text-size option)
let roll: f64 = 0;

let outX: f64 = 0, outY: f64 = 0, outRoll: f64 = 0, outFont: f64 = 1;
let lastShake: f64 = 0;

export function reset(): void {
  m0 = 0; m1 = 0; var2 = 0; b0 = 0; b1 = 0; a0 = 0; a1 = 0; pa0 = 0; pa1 = 0;
  v0 = 0; v1 = 0; p0 = 0; p1 = 0; primed = false; age = 0; still = true; stillFor = 0; active = 0; roll = 0;
  outX = 0; outY = 0; outRoll = 0; outFont = 1; lastShake = 0;
}

export function configure(
  gain_: f64, returnSec_: f64, stillThr_: f64, biasTau_: f64,
  maxPx_: f64, pxPerMm_: f64, rollOn_: bool, fontOn_: bool
): void {
  gain = gain_; returnSec = returnSec_; stillThr = stillThr_; biasTau = biasTau_;
  maxPx = maxPx_; pxPerMm = pxPerMm_; rollOn = rollOn_; fontOn = fontOn_;
}

// linear up to 60% of the limit, then a smooth bend to the limit (so normal shakes are not distorted)
function limit(x: f64, m: f64): f64 {
  const ax: f64 = Math.abs(x), k: f64 = 0.6 * m;
  if (ax <= k) return x;
  const r: f64 = ax - k, s: f64 = 0.4 * m;
  const y: f64 = k + s * Math.tanh(r / s);
  return x < 0 ? -y : y;
}

// one sensor sample: gravity-free acceleration right/up (m/s^2, screen frame),
// roll rate about the screen normal (deg/s, CCW +), sample spacing dt (s)
export function step(aRight: f64, aUp: f64, rollRate: f64, dt: f64): void {
  if (dt <= 0) return;
  if (!primed) { m0 = aRight; m1 = aUp; b0 = aRight; b1 = aUp; primed = true; }

  // short-term mean and spread of the raw signal (used only to decide "held still")
  const k: f64 = 1.0 - Math.exp(-dt / 0.3);
  const d0: f64 = aRight - m0, d1: f64 = aUp - m1;
  m0 += k * d0; m1 += k * d1;
  var2 += (d0 * d0 + d1 * d1 - var2) * k;
  const spread: f64 = Math.sqrt(var2);
  lastShake = spread;
  const dev: f64 = Math.sqrt(d0 * d0 + d1 * d1);
  if (spread > 2.0 * stillThr || dev > 3.0 * stillThr) { still = false; stillFor = 0; }
  else if (spread < stillThr) { stillFor += dt; if (stillFor >= 0.25) still = true; }
  else { stillFor = 0; }

  // bias: relearn quickly while held still, track slowly while moving
  age += dt;
  let tb: f64 = still ? 0.5 : biasTau;
  if (age < 1.0 && tb > 0.25 + age) tb = 0.25 + age;                       // warm-up: learn the offset quickly at start
  const kb: f64 = 1.0 - Math.exp(-dt / tb);
  b0 += kb * ((still ? m0 : aRight) - b0);
  b1 += kb * ((still ? m1 : aUp) - b1);

  a0 = aRight - b0; a1 = aUp - b1;

  // double integration, trapezoid rule
  const ov0: f64 = v0, ov1: f64 = v1;
  const pk: f64 = Math.exp(-dt / returnSec);                               // return to center (position)
  const vk: f64 = Math.exp(-dt / biasTau);                                 // velocity leak (forgets integration constants)
  v0 = v0 * vk + 0.5 * (pa0 + a0) * dt;
  v1 = v1 * vk + 0.5 * (pa1 + a1) * dt;
  if (still && zuptTau > 0) { const z: f64 = Math.exp(-dt / zuptTau); v0 *= z; v1 *= z; }   // zero-velocity update
  pa0 = a0; pa1 = a1;
  // anti-windup: a sustained push (braking, accelerating) must not wind the estimate far past what a shake can be
  const vmax: f64 = 0.25;
  v0 = v0 > vmax ? vmax : (v0 < -vmax ? -vmax : v0);
  v1 = v1 > vmax ? vmax : (v1 < -vmax ? -vmax : v1);
  const pks: f64 = still ? Math.exp(-dt / 0.3) : pk;                         // recenter faster while held still
  p0 = p0 * pks + 0.5 * (ov0 + v0) * dt;
  p1 = p1 * pks + 0.5 * (ov1 + v1) * dt;

  active += ((still ? 0.0 : 1.0) - active) * (1.0 - Math.exp(-dt / 0.2));
  const pmax: f64 = 1.5 * maxPx / (1000.0 * pxPerMm);
  p0 = p0 > pmax ? pmax : (p0 < -pmax ? -pmax : p0);
  p1 = p1 > pmax ? pmax : (p1 < -pmax ? -pmax : p1);
  roll = roll * pk + rollRate * dt;
  predict(0.0);
}

// Offsets for display `horizon` seconds after the newest sample: constant-acceleration
// extrapolation of the estimated position (covers read-to-draw latency).
export function predict(horizon: f64): void {
  let h: f64 = horizon;
  if (h < 0) h = 0;
  if (h > 0.08) h = 0.08;
  const x: f64 = p0 + v0 * h + 0.5 * a0 * h * h;
  const y: f64 = p1 + v1 * h + 0.5 * a1 * h * h;
  outX = limit(-gain * x * 1000.0 * pxPerMm, maxPx);      // device right -> text left
  outY = limit(gain * y * 1000.0 * pxPerMm, maxPx);       // device up -> text down (screen y grows down)
  outRoll = rollOn ? limit(gain * roll, maxRollDeg) : 0.0;
  outFont = fontOn ? 1.0 + 0.12 * active : 1.0;
}

export function offsetX(): f64 { return outX; }
export function offsetY(): f64 { return outY; }
export function offsetRoll(): f64 { return outRoll; }
export function fontScale(): f64 { return outFont; }
export function shakeRms(): f64 { return lastShake; }
export function estRightMm(): f64 { return p0 * 1000.0; }
export function estUpMm(): f64 { return p1 * 1000.0; }
export function velRight(): f64 { return v0; }
export function velUp(): f64 { return v1; }
export function biasRight(): f64 { return b0; }
export function biasUp(): f64 { return b1; }
export function isStill(): f64 { return still ? 1.0 : 0.0; }
