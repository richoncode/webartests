// Shake stabilizer core (AssemblyScript -> WebAssembly), physical-units version with intentional-motion handling.
//
// Idea from US 9,990,003 B2 ("Motion effect reduction for displays and touch input"):
// integrate accelerometer data to a device displacement, shift the rendered content the opposite
// way, optionally compensate less than fully (dampening factor), use a motion threshold, return to a rest state.
//
//   gravity-free acceleration (m/s^2, screen frame) -> bias removal -> double integration -> metres
//   metres * 1000 * (CSS px per mm) -> px; text offset = -gain * displacement (gain 1.0 = exact)
//
// SHAKE vs INTENTIONAL MOTION. Shakes are short, back-and-forth movements a few mm wide. A big or long
// one-directional move (the user moving the phone on purpose) must NOT be followed. Any linear estimator
// that is high-passed to reject drift undershoots after a move (a second-order high-pass crosses zero after a
// step; here: the 1 s bias tracker and the velocity leak), so the text would be thrown to the other side when
// the move stops. Instead the core detects intentional motion on the estimated velocity (one direction for
// more than 0.3 s, or more than 12 mm in one direction) and then:
//   - freezes and zeroes the shake estimate (so nothing can rebound later),
//   - lets the text offset ease to 0 along an exponential (monotonic, critically damped, no overshoot),
//   - watches the velocity with a separate slow-leak tracker until the phone has stopped (or 6 s), waits,
//     then restarts the shake estimate from rest and fades compensation back in over about 0.35 s.
//
// Drift control for shakes is kept small: held-still detection (zero velocity, fast recenter, bias relearn),
// a 1 s bias tracker + velocity leak while moving, and a leaky position integrator (return-to-center time).
//
// Edge safety: the JS side tells the core how far the text block may move in each direction (the actual
// margin between the block and its frame). The offset is limited with a soft knee: linear up to 60% of the
// limit, then a smooth bend that reaches the limit and never exceeds it.
//
// Axes: "right" and "up" are in screen space (JS rotates device axes into screen axes first).
// Units: acceleration m/s^2, time s, displacement m, angles deg, offsets px (x right, y down).

let gain: f64 = 1.0;
let returnSec: f64 = 2.0;
let stillThr: f64 = 0.03;      // m/s^2: spread of acceleration below which the phone counts as held still
let biasTau: f64 = 1.0;        // s: drift time: bias tracker + velocity leak while moving
let maxPx: f64 = 40.0;         // cap on the shift in px (in addition to the per-direction limits below)
let pxPerMm: f64 = 6.0;
let maxRollDeg: f64 = 5.0;
let rollOn: bool = false;
let fontOn: bool = false;
let zuptTau: f64 = 0.1;        // s: how fast velocity is pulled to 0 while the phone is held still
let limL: f64 = 1.0e9, limR: f64 = 1.0e9, limU: f64 = 1.0e9, limD: f64 = 1.0e9;   // px the text may move left/right/up/down

const INTENT_RUN_S: f64 = 0.30;        // one-directional velocity for this long (with at least INTENT_RUN_MIN_M of travel)
const INTENT_RUN_MIN_M: f64 = 0.0025;
const INTENT_BIG_M: f64 = 0.012;       // or this much one-directional travel
const V_DEADBAND: f64 = 0.008;         // m/s: below this the velocity counts as zero for run tracking
const EASE_S: f64 = 0.25;              // s: time constant of the ease to center during/after intentional motion
const FADE_IN_S: f64 = 0.35;           // s: compensation fades back in after intentional motion
const CALM_V: f64 = 0.025;             // m/s: intentional motion counts as over below this speed ...
const CALM_S: f64 = 0.2;               // ... for this long
const INTENT_MAX_S: f64 = 6.0;

let m0: f64 = 0, m1: f64 = 0;
let var2: f64 = 0;
let b0: f64 = 0, b1: f64 = 0;
let bs0: f64 = 0, bs1: f64 = 0;   // slowly lagging copy of the bias: what the bias was before a move began (the fast one learns part of the move)
let a0: f64 = 0, a1: f64 = 0;
let pa0: f64 = 0, pa1: f64 = 0;
let v0: f64 = 0, v1: f64 = 0;
let p0: f64 = 0, p1: f64 = 0;
let primed: bool = false;
let age: f64 = 0;
let still: bool = true;
let stillFor: f64 = 0;
let active: f64 = 0;
let roll: f64 = 0;

// intentional-motion state
let intent: bool = false;
let intentT: f64 = 0, calmT: f64 = 0;
let vi0: f64 = 0, vi1: f64 = 0;                 // velocity tracker used only while intent is true
let rs0: f64 = 0, rT0: f64 = 0, rE0: f64 = 0;   // one-directional run tracking, axis 0
let rs1: f64 = 0, rT1: f64 = 0, rE1: f64 = 0;   // axis 1
let g: f64 = 1.0;                               // 0 during intent, fades back to 1 afterwards
let o0: f64 = 0, o1: f64 = 0;                   // smoothed offset px (x right, y down)
let t0x: f64 = 0, t0y: f64 = 0;                 // target offset at zero look-ahead (from the last step)

let outX: f64 = 0, outY: f64 = 0, outRoll: f64 = 0, outFont: f64 = 1;
let lastShake: f64 = 0;

export function reset(): void {
  m0 = 0; m1 = 0; var2 = 0; b0 = 0; b1 = 0; bs0 = 0; bs1 = 0; a0 = 0; a1 = 0; pa0 = 0; pa1 = 0;
  v0 = 0; v1 = 0; p0 = 0; p1 = 0; primed = false; age = 0; still = true; stillFor = 0; active = 0; roll = 0;
  intent = false; intentT = 0; calmT = 0; vi0 = 0; vi1 = 0;
  rs0 = 0; rT0 = 0; rE0 = 0; rs1 = 0; rT1 = 0; rE1 = 0; g = 1.0; o0 = 0; o1 = 0; t0x = 0; t0y = 0;
  outX = 0; outY = 0; outRoll = 0; outFont = 1; lastShake = 0;
}

export function configure(
  gain_: f64, returnSec_: f64, stillThr_: f64, biasTau_: f64,
  maxPx_: f64, pxPerMm_: f64, rollOn_: bool, fontOn_: bool
): void {
  gain = gain_; returnSec = returnSec_; stillThr = stillThr_; biasTau = biasTau_;
  maxPx = maxPx_; pxPerMm = pxPerMm_; rollOn = rollOn_; fontOn = fontOn_;
}

// how far (px) the text block may move: left, right, up, down (distance from the block to its frame edge)
export function setLimits(left: f64, right: f64, up: f64, down: f64): void {
  limL = left < 0 ? 0 : left; limR = right < 0 ? 0 : right; limU = up < 0 ? 0 : up; limD = down < 0 ? 0 : down;
}

// linear up to 60% of the limit m, then a smooth bend that approaches m and never exceeds it
function knee(x: f64, m: f64): f64 {
  if (m <= 0) return 0;
  const ax: f64 = Math.abs(x), k: f64 = 0.6 * m;
  if (ax <= k) return x;
  const s: f64 = 0.4 * m;
  const y: f64 = k + s * Math.tanh((ax - k) / s);
  return x < 0 ? -y : y;
}
function capPx(m: f64): f64 { return m < maxPx ? m : maxPx; }
function limX(x: f64): f64 { return knee(x, capPx(x > 0 ? limR : limL)); }       // x > 0: text moves right
function limY(y: f64): f64 { return knee(y, capPx(y > 0 ? limD : limU)); }       // y > 0: text moves down

function runStep0(v: f64, dt: f64): bool {
  const sv: f64 = v > V_DEADBAND ? 1.0 : (v < -V_DEADBAND ? -1.0 : 0.0);
  if (sv != rs0) { rs0 = sv; rT0 = 0; rE0 = 0; }
  else if (sv != 0) { rT0 += dt; rE0 += Math.abs(v) * dt; }
  return sv != 0 && ((rT0 > INTENT_RUN_S && rE0 > INTENT_RUN_MIN_M) || rE0 > INTENT_BIG_M);
}
function runStep1(v: f64, dt: f64): bool {
  const sv: f64 = v > V_DEADBAND ? 1.0 : (v < -V_DEADBAND ? -1.0 : 0.0);
  if (sv != rs1) { rs1 = sv; rT1 = 0; rE1 = 0; }
  else if (sv != 0) { rT1 += dt; rE1 += Math.abs(v) * dt; }
  return sv != 0 && ((rT1 > INTENT_RUN_S && rE1 > INTENT_RUN_MIN_M) || rE1 > INTENT_BIG_M);
}
function clearShakeEstimate(): void {
  v0 = 0; v1 = 0; p0 = 0; p1 = 0; pa0 = a0; pa1 = a1; roll = 0;
  rs0 = 0; rT0 = 0; rE0 = 0; rs1 = 0; rT1 = 0; rE1 = 0;
}

// one sensor sample: gravity-free acceleration right/up (m/s^2, screen frame),
// roll rate about the screen normal (deg/s, CCW +), sample spacing dt (s)
export function step(aRight: f64, aUp: f64, rollRate: f64, dt: f64): void {
  if (dt <= 0) return;
  if (!primed) { m0 = aRight; m1 = aUp; b0 = aRight; b1 = aUp; bs0 = aRight; bs1 = aUp; primed = true; }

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

  // bias: relearn quickly while held still, track slowly while moving; frozen during intentional motion
  age += dt;
  if (!intent) {
    let tb: f64 = still ? 0.5 : biasTau;
    if (age < 1.0 && tb > 0.25 + age) tb = 0.25 + age;                     // warm-up: learn the offset quickly at start
    const kb: f64 = 1.0 - Math.exp(-dt / tb);
    b0 += kb * ((still ? m0 : aRight) - b0);
    b1 += kb * ((still ? m1 : aUp) - b1);
    const ks: f64 = 1.0 - Math.exp(-dt / (age < 1.0 ? 0.5 : 3.0));
    bs0 += ks * (b0 - bs0); bs1 += ks * (b1 - bs1);
  }
  a0 = aRight - b0; a1 = aUp - b1;

  if (!intent) {
    // double integration, trapezoid rule, with the small drift control
    const ov0: f64 = v0, ov1: f64 = v1;
    const pk: f64 = Math.exp(-dt / returnSec);
    const vk: f64 = Math.exp(-dt / biasTau);
    v0 = v0 * vk + 0.5 * (pa0 + a0) * dt;
    v1 = v1 * vk + 0.5 * (pa1 + a1) * dt;
    if (still && zuptTau > 0) { const z: f64 = Math.exp(-dt / zuptTau); v0 *= z; v1 *= z; }
    pa0 = a0; pa1 = a1;
    const pks: f64 = still ? Math.exp(-dt / 0.3) : pk;                       // recenter faster while held still
    p0 = p0 * pks + 0.5 * (ov0 + v0) * dt;
    p1 = p1 * pks + 0.5 * (ov1 + v1) * dt;
    roll = roll * pk + rollRate * dt;
    active += ((still ? 0.0 : 1.0) - active) * (1.0 - Math.exp(-dt / 0.2));

    // intentional motion? one-directional velocity for too long, or too far
    const i0: bool = runStep0(v0, dt), i1: bool = runStep1(v1, dt);
    if (i0 || i1) {
      intent = true; intentT = 0; calmT = 0;
      vi0 = v0; vi1 = v1;
      b0 = bs0; b1 = bs1;                      // forget the part of the move the fast bias tracker has already learned
      a0 = aRight - b0; a1 = aUp - b1;
      clearShakeEstimate();
    }
  } else {
    // intentional motion: the shake estimate stays zero; track speed only to know when the phone has stopped
    intentT += dt;
    const lk: f64 = Math.exp(-dt / 6.0);
    vi0 = vi0 * lk + 0.5 * (pa0 + a0) * dt;
    vi1 = vi1 * lk + 0.5 * (pa1 + a1) * dt;
    pa0 = a0; pa1 = a1;
    const sp: f64 = Math.max(Math.abs(vi0), Math.abs(vi1));
    if (sp < CALM_V) calmT += dt; else calmT = 0;
    if ((calmT >= CALM_S && intentT >= 0.25) || intentT > INTENT_MAX_S) {
      intent = false; vi0 = 0; vi1 = 0; calmT = 0;
      clearShakeEstimate(); still = false; stillFor = 0;
    }
  }

  // gate: 0 during intentional motion, fades back to 1 afterwards
  if (intent) g = 0.0; else g += (1.0 - g) * (1.0 - Math.exp(-dt / FADE_IN_S));

  // text offset: follows the shake estimate exactly in shake mode (g = 1); eases to the target
  // along an exponential otherwise, which cannot overshoot
  t0x = intent ? 0.0 : limX(-gain * p0 * 1000.0 * pxPerMm);
  t0y = intent ? 0.0 : limY(gain * p1 * 1000.0 * pxPerMm);
  const tau: f64 = intent ? EASE_S : EASE_S * (1.0 - g);
  const ko: f64 = tau < 1.0e-4 ? 1.0 : 1.0 - Math.exp(-dt / tau);
  o0 += (t0x - o0) * ko;
  o1 += (t0y - o1) * ko;
  predict(0.0);
}

// Offsets for display `horizon` seconds after the newest sample: constant-acceleration
// extrapolation of the estimated position (covers read-to-draw latency), scaled by the gate.
export function predict(horizon: f64): void {
  let h: f64 = horizon;
  if (h < 0) h = 0;
  if (h > 0.08) h = 0.08;
  let tx: f64 = t0x, ty: f64 = t0y;
  if (!intent && g > 0) {
    const x: f64 = p0 + v0 * h + 0.5 * a0 * h * h;
    const y: f64 = p1 + v1 * h + 0.5 * a1 * h * h;
    tx = limX(-gain * x * 1000.0 * pxPerMm);
    ty = limY(gain * y * 1000.0 * pxPerMm);
  }
  let ox: f64 = o0 + g * (tx - t0x), oy: f64 = o1 + g * (ty - t0y);
  // final guard: never beyond the limits (the look-ahead delta is added after the knee)
  const mr: f64 = capPx(limR), ml: f64 = capPx(limL), md: f64 = capPx(limD), mu: f64 = capPx(limU);
  ox = ox > mr ? mr : (ox < -ml ? -ml : ox);
  oy = oy > md ? md : (oy < -mu ? -mu : oy);
  outX = ox; outY = oy;
  const rl: f64 = gain * roll * g;
  outRoll = rollOn ? (rl > maxRollDeg ? maxRollDeg : (rl < -maxRollDeg ? -maxRollDeg : rl)) : 0.0;
  outFont = fontOn ? 1.0 + 0.12 * active * g : 1.0;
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
export function isIntent(): f64 { return intent ? 1.0 : 0.0; }
export function gateValue(): f64 { return g; }
