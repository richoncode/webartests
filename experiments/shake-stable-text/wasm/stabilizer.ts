// Shake stabilizer core (AssemblyScript -> WebAssembly).
// Method (browser remake of the idea in US 9,990,003 B2, "Motion effect reduction
// for displays and touch input"): integrate accelerometer data to a device
// displacement, then shift the rendered content the opposite way. The patent text
// describes integrating with mass/damping filters, a motion threshold, a
// dampening factor, and returning to a rest state. The high-pass filtering of the
// acceleration and of the integrated velocity, the leaky position integrator,
// soft clamp and gyro roll below are this demo's own practical choices.
//
// Axes: "right" and "up" are in screen space (JS rotates device axes first).
// Units: acceleration m/s^2, time s, displacement m, angles deg.

let gain: f64 = 1.0;
let cutoffHz: f64 = 1.0;
let threshold: f64 = 0.15;
let returnSec: f64 = 0.6;
let maxPx: f64 = 40.0;
let pxPerM: f64 = 9000.0;
let maxRollDeg: f64 = 5.0;
let rollOn: bool = true;
let fontOn: bool = false;


// per-axis state: 0 = right, 1 = up
let lp0: f64 = 0, lp1: f64 = 0;     // low-pass (gravity / slow drift) estimates
let q0: f64 = 0, q1: f64 = 0;       // high-pass on velocity (removes integration drift)
let v0: f64 = 0, v1: f64 = 0;       // velocity m/s
let p0: f64 = 0, p1: f64 = 0;       // displacement m
let primed: bool = false;
let rms2: f64 = 0;                  // running mean-square of high-passed accel
let on: bool = false;               // hysteresis state of the threshold gate
let active: f64 = 0;                // smoothed 0..1 gate
let roll: f64 = 0;                  // integrated roll (deg), leaky

let outX: f64 = 0, outY: f64 = 0, outRoll: f64 = 0, outFont: f64 = 1;

export function reset(): void {
  lp0 = 0; lp1 = 0; v0 = 0; v1 = 0; q0 = 0; q1 = 0; p0 = 0; p1 = 0; primed = false;
  rms2 = 0; on = false; active = 0; roll = 0;
  outX = 0; outY = 0; outRoll = 0; outFont = 1;
}

export function configure(
  gain_: f64, cutoffHz_: f64, threshold_: f64, returnSec_: f64,
  maxPx_: f64, pxPerM_: f64, rollOn_: bool, fontOn_: bool
): void {
  gain = gain_; cutoffHz = cutoffHz_; threshold = threshold_; returnSec = returnSec_;
  maxPx = maxPx_; pxPerM = pxPerM_; rollOn = rollOn_; fontOn = fontOn_;
}

function softClamp(x: f64, m: f64): f64 {
  // smooth saturation: ~linear near 0, never exceeds +-m
  return m * Math.tanh(x / m);
}

// one sensor sample: accel right/up (m/s^2), roll rate about screen normal (deg/s, CCW +)
export function step(aRight: f64, aUp: f64, rollRate: f64, dt: f64): void {
  if (dt <= 0) return;
  if (!primed) { lp0 = aRight; lp1 = aUp; primed = true; }

  // 1) high-pass: remove gravity and slow hand movement, keep shake
  const rc: f64 = 1.0 / (2.0 * Math.PI * cutoffHz);
  const alpha: f64 = dt / (rc + dt);
  lp0 += alpha * (aRight - lp0);
  lp1 += alpha * (aUp - lp1);
  const h0: f64 = aRight - lp0;
  const h1: f64 = aUp - lp1;

  // 2) shake level (RMS over ~0.25 s) and threshold gate with hysteresis
  rms2 += (h0 * h0 + h1 * h1 - rms2) * (1.0 - Math.exp(-dt / 0.25));
  const shake: f64 = Math.sqrt(rms2);
  if (!on && shake > threshold) on = true;
  else if (on && shake < threshold * 0.6) on = false;
  const target: f64 = on ? 1.0 : 0.0;
  const tau: f64 = target > active ? 0.12 : 0.4;
  active += (target - active) * (1.0 - Math.exp(-dt / tau));

  // 3) leaky double integration: accel -> velocity -> displacement
  v0 += h0 * dt;
  v1 += h1 * dt;
  q0 += alpha * (v0 - q0);
  q1 += alpha * (v1 - q1);
  const hv0: f64 = v0 - q0;
  const hv1: f64 = v1 - q1;
  const pk: f64 = Math.exp(-dt / returnSec);
  p0 = p0 * pk + hv0 * dt;
  p1 = p1 * pk + hv1 * dt;

  // 4) move the content opposite to the device (screen y grows downward)
  outX = softClamp(-gain * active * p0 * pxPerM, maxPx);
  outY = softClamp(gain * active * p1 * pxPerM, maxPx);

  // 5) roll from the gyro: leaky integral, counter-rotate (CSS + is clockwise)
  roll = roll * pk + rollRate * dt;
  outRoll = rollOn ? softClamp(gain * roll, maxRollDeg) : 0.0;

  outFont = fontOn ? 1.0 + 0.12 * active : 1.0;
  lastShake = shake;
  lastDx = p0; lastDy = p1;
}

let lastShake: f64 = 0, lastDx: f64 = 0, lastDy: f64 = 0;

export function offsetX(): f64 { return outX; }
export function offsetY(): f64 { return outY; }
export function offsetRoll(): f64 { return outRoll; }
export function fontScale(): f64 { return outFont; }
export function shakeRms(): f64 { return lastShake; }
export function estRightMm(): f64 { return lastDx * 1000.0; }
export function estUpMm(): f64 { return lastDy * 1000.0; }
export function gateActive(): f64 { return active; }
