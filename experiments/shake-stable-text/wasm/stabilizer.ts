// Shake stabilizer core (AssemblyScript -> WebAssembly), physical-units version with intentional-motion handling.
//
// Idea from US 9,990,003 B2 ("Motion effect reduction for displays and touch input"):
// integrate accelerometer data to a device displacement, shift the rendered content the opposite
// way, optionally compensate less than fully (dampening factor), use a motion threshold, return to a rest state.
//
//   gravity-free acceleration (m/s^2, screen frame) -> bias removal -> double integration -> metres
//   metres * 1000 * (CSS px per mm) -> px; text offset = -gain * displacement (gain 1.0 = exact)
//
// MODES: mode 0 = shake + move detect (below); mode 1 = "previous (v180)": the PR #180 estimator (velocity/position clamps, no move detection) plus the edge limits.
//
// SHAKE vs INTENTIONAL MOTION. Shakes are short, back-and-forth movements a few mm wide. A big or long
// one-directional move (the user moving the phone on purpose) must NOT be followed. Any linear estimator
// that is high-passed to reject drift undershoots after a move (a second-order high-pass crosses zero after a
// step; here: the 1 s bias tracker and the velocity leak), so the text would be thrown to the other side when
// the move stops. Instead the core detects intentional motion on the estimated velocity: one direction for
// more than 0.3 s with a few mm of travel, AND not a vigorous oscillation (see the shake-energy veto below). Peak size alone never counts:
// a hard 3-6 Hz hand shake has half-swings of 10-20 mm, but its velocity reverses every 80-170 ms. Then:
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
const INTENT_RUN_MIN_M: f64 = 0.003;
const INTENT_BIG_M: f64 = 0.012;       // one-direction travel that also counts, but only if the velocity has not been reversing (see flips)
const FLIP_V: f64 = 0.03;              // m/s: velocity must pass this on the other side to count as a reversal
const FLIP_TAU: f64 = 0.5;             // s: reversals are counted over about this window
const FLIPS_MAX: f64 = 1.6;            // a shake reverses every 80-170 ms (3+ counts in the window); a move reverses at most once
const HF_TAU: f64 = 0.4;               // s: window of the shake-energy measure
const HF_LP_TAU: f64 = 0.08;           // s: acceleration minus its 2 Hz low-pass = the oscillating part
const HF_VETO: f64 = 0.5;              // m/s^2 rms of the oscillating part: above this a run is a shake, not a deliberate move
const HF_RESUME: f64 = 0.5;            // m/s^2: oscillation this strong for HF_RESUME_S ends a deliberate-move state at once
const HF_RESUME_S: f64 = 0.15;
const WARMUP_S: f64 = 1.5;             // s after reset before the detector may fire
let VIG_LO: f64 = 0.8, VIG_HI: f64 = 2.0, VIG_VLEAK: f64 = 0.7, VIG_PLEAK: f64 = 0.85;
export function tuneVig(lo: f64, hi: f64, vleak: f64, pleak: f64): void { VIG_LO = lo; VIG_HI = hi; VIG_VLEAK = vleak; VIG_PLEAK = pleak; }
function clamp01(x: f64): f64 { return x < 0 ? 0 : (x > 1 ? 1 : x); }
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
let mode: i32 = 0;                 // 0 = shake + move detect, 1 = previous (v180) + edge limits
let intent: bool = false;
let intentT: f64 = 0, calmT: f64 = 0;
let vi0: f64 = 0, vi1: f64 = 0;                 // velocity tracker used only while intent is true
let fs0: f64 = 0, fs1: f64 = 0, fc0: f64 = 0, fc1: f64 = 0;   // velocity reversal tracking (sign state, decaying count)
let rs0: f64 = 0, rT0: f64 = 0, rE0: f64 = 0;   // one-directional run tracking, axis 0
let rs1: f64 = 0, rT1: f64 = 0, rE1: f64 = 0;   // axis 1
let lp0: f64 = 0, lp1: f64 = 0, hfVar: f64 = 0, resumeT: f64 = 0;   // oscillation-energy measure
let pe0: f64 = 0, pe1: f64 = 0;                 // estimate shown in the readouts while the shake estimate is cleared
let dbgCode: i32 = 0, dbgN: i32 = 0, vetoN: i32 = 0;   // last time the detector fired (code), how many times it fired, how many runs the shake-energy veto stopped
let dbgA: f64 = 0, dbgB: f64 = 0, dbgC: f64 = 0, vetoHf: f64 = 0, vetoRun: f64 = 0;
let endCode: i32 = 0;
let endA: f64 = 0, endB: f64 = 0, endC: f64 = 0;
let g: f64 = 1.0;                               // 0 during intent, fades back to 1 afterwards
let o0: f64 = 0, o1: f64 = 0;                   // smoothed offset px (x right, y down)
let t0x: f64 = 0, t0y: f64 = 0;                 // target offset at zero look-ahead (from the last step)

let outX: f64 = 0, outY: f64 = 0, outRoll: f64 = 0, outFont: f64 = 1;
let lastShake: f64 = 0;

export function reset(): void {
  m0 = 0; m1 = 0; var2 = 0; b0 = 0; b1 = 0; bs0 = 0; bs1 = 0; a0 = 0; a1 = 0; pa0 = 0; pa1 = 0;
  v0 = 0; v1 = 0; p0 = 0; p1 = 0; primed = false; age = 0; still = true; stillFor = 0; active = 0; roll = 0;
  intent = false; intentT = 0; calmT = 0; vi0 = 0; vi1 = 0;
  fs0 = 0; fs1 = 0; fc0 = 0; fc1 = 0; lp0 = 0; lp1 = 0; hfVar = 0; resumeT = 0; pe0 = 0; pe1 = 0; dbgCode = 0; endCode = 0; endA = 0; endB = 0; endC = 0; dbgN = 0; vetoN = 0; dbgA = 0; dbgB = 0; dbgC = 0; vetoHf = 0; vetoRun = 0;
  rs0 = 0; rT0 = 0; rE0 = 0; rs1 = 0; rT1 = 0; rE1 = 0; g = 1.0; o0 = 0; o1 = 0; t0x = 0; t0y = 0;
  outX = 0; outY = 0; outRoll = 0; outFont = 1; lastShake = 0;
  q0 = 0; q1 = 0; r0 = 0; r1 = 0;
}

export function configure(
  gain_: f64, returnSec_: f64, stillThr_: f64, biasTau_: f64,
  maxPx_: f64, pxPerMm_: f64, rollOn_: bool, fontOn_: bool
): void {
  gain = gain_; returnSec = returnSec_; stillThr = stillThr_; biasTau = biasTau_;
  maxPx = maxPx_; pxPerMm = pxPerMm_; rollOn = rollOn_; fontOn = fontOn_;
}

export function setMode(m: i32): void {
  if (m == mode) return;
  q0 = 0; q1 = 0; r0 = 0; r1 = 0;
  mode = m; intent = false; vi0 = 0; vi1 = 0; calmT = 0; resumeT = 0; pe0 = 0; pe1 = 0; g = 1.0; v0 = 0; v1 = 0; p0 = 0; p1 = 0; o0 = 0; o1 = 0;
  rs0 = 0; rT0 = 0; rE0 = 0; rs1 = 0; rT1 = 0; rE1 = 0;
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

function flipStep0(v: f64, dt: f64): void {
  fc0 *= Math.exp(-dt / FLIP_TAU);
  const sv: f64 = v > FLIP_V ? 1.0 : (v < -FLIP_V ? -1.0 : fs0);
  if (sv != fs0) { if (fs0 != 0) fc0 += 1.0; fs0 = sv; }
}
function flipStep1(v: f64, dt: f64): void {
  fc1 *= Math.exp(-dt / FLIP_TAU);
  const sv: f64 = v > FLIP_V ? 1.0 : (v < -FLIP_V ? -1.0 : fs1);
  if (sv != fs1) { if (fs1 != 0) fc1 += 1.0; fs1 = sv; }
}
function runStep0(v: f64, dt: f64): bool {
  const sv: f64 = v > V_DEADBAND ? 1.0 : (v < -V_DEADBAND ? -1.0 : 0.0);
  if (sv != rs0) { rs0 = sv; rT0 = 0; rE0 = 0; }
  else if (sv != 0) { rT0 += dt; rE0 += Math.abs(v) * dt; }
  return sv != 0 && ((rT0 > INTENT_RUN_S && rE0 > INTENT_RUN_MIN_M) || (rE0 > INTENT_BIG_M && fc0 < FLIPS_MAX));
}
function runStep1(v: f64, dt: f64): bool {
  const sv: f64 = v > V_DEADBAND ? 1.0 : (v < -V_DEADBAND ? -1.0 : 0.0);
  if (sv != rs1) { rs1 = sv; rT1 = 0; rE1 = 0; }
  else if (sv != 0) { rT1 += dt; rE1 += Math.abs(v) * dt; }
  return sv != 0 && ((rT1 > INTENT_RUN_S && rE1 > INTENT_RUN_MIN_M) || (rE1 > INTENT_BIG_M && fc1 < FLIPS_MAX));
}
let clampFlags: i32 = 0;
// position high-pass (new mode only): the slow part of the displacement estimate is acceleration-sensor drift (gravity-separation error, bias
// error), not shake. Shake is 3-6 Hz; subtract a slow low-pass of the position estimate (cascade of two, so DC and very slow drift are removed twice over).
let PHP_TAU: f64 = 0.3, PHP_ORD: f64 = 2.0;
let q0: f64 = 0, q1: f64 = 0, r0: f64 = 0, r1: f64 = 0;
export function tunePhp(tau: f64, ord: f64): void { PHP_TAU = tau; PHP_ORD = ord; }
function slow0(): f64 { return PHP_ORD > 1.5 ? 2.0 * q0 - r0 : q0; }
function slow1(): f64 { return PHP_ORD > 1.5 ? 2.0 * q1 - r1 : q1; }
let PHP_LO: f64 = 0.0015, PHP_HI: f64 = 0.004;   // m: the slow part is only subtracted once it is larger than a shake produces (fades in between LO and HI)
export function tunePhpGate(lo: f64, hi: f64): void { PHP_LO = lo; PHP_HI = hi; }
function phpW(sl: f64): f64 { const a: f64 = Math.abs(sl); return a <= PHP_LO ? 0.0 : (a >= PHP_HI ? 1.0 : (a - PHP_LO) / (PHP_HI - PHP_LO)); }
function hp0(): f64 { if (mode != 0 || PHP_TAU <= 0) return p0; const sl: f64 = slow0(); return p0 - phpW(sl) * sl; }
function hp1(): f64 { if (mode != 0 || PHP_TAU <= 0) return p1; const sl: f64 = slow1(); return p1 - phpW(sl) * sl; }
// state snapshot for recordings: lets the replay tool start the core from the exact state the page had when Record was tapped
const STATE_N: i32 = 70;
export function stateCount(): i32 { return STATE_N; }
export function stateGet(i: i32): f64 {
  switch (i) {
    case 0: return <f64>m0;
    case 1: return <f64>m1;
    case 2: return <f64>var2;
    case 3: return <f64>b0;
    case 4: return <f64>b1;
    case 5: return <f64>bs0;
    case 6: return <f64>bs1;
    case 7: return <f64>a0;
    case 8: return <f64>a1;
    case 9: return <f64>pa0;
    case 10: return <f64>pa1;
    case 11: return <f64>v0;
    case 12: return <f64>v1;
    case 13: return <f64>p0;
    case 14: return <f64>p1;
    case 15: return <f64>primed;
    case 16: return <f64>age;
    case 17: return <f64>still;
    case 18: return <f64>stillFor;
    case 19: return <f64>active;
    case 20: return <f64>roll;
    case 21: return <f64>mode;
    case 22: return <f64>intent;
    case 23: return <f64>intentT;
    case 24: return <f64>calmT;
    case 25: return <f64>vi0;
    case 26: return <f64>vi1;
    case 27: return <f64>fs0;
    case 28: return <f64>fs1;
    case 29: return <f64>fc0;
    case 30: return <f64>fc1;
    case 31: return <f64>rs0;
    case 32: return <f64>rT0;
    case 33: return <f64>rE0;
    case 34: return <f64>rs1;
    case 35: return <f64>rT1;
    case 36: return <f64>rE1;
    case 37: return <f64>lp0;
    case 38: return <f64>lp1;
    case 39: return <f64>hfVar;
    case 40: return <f64>resumeT;
    case 41: return <f64>pe0;
    case 42: return <f64>pe1;
    case 43: return <f64>dbgCode;
    case 44: return <f64>dbgN;
    case 45: return <f64>vetoN;
    case 46: return <f64>dbgA;
    case 47: return <f64>dbgB;
    case 48: return <f64>dbgC;
    case 49: return <f64>vetoHf;
    case 50: return <f64>vetoRun;
    case 51: return <f64>endCode;
    case 52: return <f64>endA;
    case 53: return <f64>endB;
    case 54: return <f64>endC;
    case 55: return <f64>g;
    case 56: return <f64>o0;
    case 57: return <f64>o1;
    case 58: return <f64>t0x;
    case 59: return <f64>t0y;
    case 60: return <f64>outX;
    case 61: return <f64>outY;
    case 62: return <f64>outRoll;
    case 63: return <f64>outFont;
    case 64: return <f64>lastShake;
    case 65: return <f64>clampFlags;
    case 66: return q0;
    case 67: return q1;
    case 68: return r0;
    case 69: return r1;
  }
  return 0; }
export function stateSet(i: i32, x: f64): void {
  switch (i) {
    case 0: m0 = x; break;
    case 1: m1 = x; break;
    case 2: var2 = x; break;
    case 3: b0 = x; break;
    case 4: b1 = x; break;
    case 5: bs0 = x; break;
    case 6: bs1 = x; break;
    case 7: a0 = x; break;
    case 8: a1 = x; break;
    case 9: pa0 = x; break;
    case 10: pa1 = x; break;
    case 11: v0 = x; break;
    case 12: v1 = x; break;
    case 13: p0 = x; break;
    case 14: p1 = x; break;
    case 15: primed = x != 0; break;
    case 16: age = x; break;
    case 17: still = x != 0; break;
    case 18: stillFor = x; break;
    case 19: active = x; break;
    case 20: roll = x; break;
    case 21: mode = <i32>x; break;
    case 22: intent = x != 0; break;
    case 23: intentT = x; break;
    case 24: calmT = x; break;
    case 25: vi0 = x; break;
    case 26: vi1 = x; break;
    case 27: fs0 = x; break;
    case 28: fs1 = x; break;
    case 29: fc0 = x; break;
    case 30: fc1 = x; break;
    case 31: rs0 = x; break;
    case 32: rT0 = x; break;
    case 33: rE0 = x; break;
    case 34: rs1 = x; break;
    case 35: rT1 = x; break;
    case 36: rE1 = x; break;
    case 37: lp0 = x; break;
    case 38: lp1 = x; break;
    case 39: hfVar = x; break;
    case 40: resumeT = x; break;
    case 41: pe0 = x; break;
    case 42: pe1 = x; break;
    case 43: dbgCode = <i32>x; break;
    case 44: dbgN = <i32>x; break;
    case 45: vetoN = <i32>x; break;
    case 46: dbgA = x; break;
    case 47: dbgB = x; break;
    case 48: dbgC = x; break;
    case 49: vetoHf = x; break;
    case 50: vetoRun = x; break;
    case 51: endCode = <i32>x; break;
    case 52: endA = x; break;
    case 53: endB = x; break;
    case 54: endC = x; break;
    case 55: g = x; break;
    case 56: o0 = x; break;
    case 57: o1 = x; break;
    case 58: t0x = x; break;
    case 59: t0y = x; break;
    case 60: outX = x; break;
    case 61: outY = x; break;
    case 62: outRoll = x; break;
    case 63: outFont = x; break;
    case 64: lastShake = x; break;
    case 65: clampFlags = <i32>x; break;
    case 66: q0 = x; break;
    case 67: q1 = x; break;
    case 68: r0 = x; break;
    case 69: r1 = x; break;
  } }
// state order (then q0 q1 r0 r1): m0 m1 var2 b0 b1 bs0 bs1 a0 a1 pa0 pa1 v0 v1 p0 p1 primed age still stillFor active roll mode intent intentT calmT vi0 vi1 fs0 fs1 fc0 fc1 rs0 rT0 rE0 rs1 rT1 rE1 lp0 lp1 hfVar resumeT pe0 pe1 dbgCode dbgN vetoN dbgA dbgB dbgC vetoHf vetoRun endCode endA endB endC g o0 o1 t0x t0y outX outY outRoll outFont lastShake clampFlags
export function clampFlagsOut(): f64 { return <f64>clampFlags; }
function clearShakeEstimate(): void {
  q0 = 0; q1 = 0; r0 = 0; r1 = 0;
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

  // oscillation energy: the part of the acceleration above about 2 Hz (acceleration minus its short low-pass), rms over about 0.4 s
  const kl: f64 = 1.0 - Math.exp(-dt / HF_LP_TAU);
  lp0 += kl * (aRight - lp0); lp1 += kl * (aUp - lp1);
  const h0: f64 = aRight - lp0, h1: f64 = aUp - lp1;
  hfVar += (h0 * h0 + h1 * h1 - hfVar) * (1.0 - Math.exp(-dt / HF_TAU));
  const hfRms: f64 = Math.sqrt(hfVar);

  // vigorous oscillation (new mode only): the mean of a hard, irregular shake wanders by far more than the shake is wide, so use
  // a slower bias tracker (its ripple is smaller) and faster velocity/position leaks (the wander is slower than the shake band)
  const vig: f64 = mode == 1 ? 0.0 : clamp01((hfRms - VIG_LO) / (VIG_HI - VIG_LO));
  const biasTauE: f64 = biasTau * (1.0 + 2.0 * vig);
  const vTauE: f64 = biasTau * (1.0 - VIG_VLEAK * vig);
  const pTauE: f64 = returnSec * (1.0 - VIG_PLEAK * vig);

  // bias: relearn quickly while held still, track slowly while moving; frozen during intentional motion
  age += dt;
  if (!intent) {
    let tb: f64 = still ? 0.5 : biasTauE;
    if (age < 1.0 && tb > 0.25 + age) tb = 0.25 + age;                     // warm-up: learn the offset quickly at start
    const kb: f64 = 1.0 - Math.exp(-dt / tb);
    b0 += kb * ((still ? m0 : aRight) - b0);
    b1 += kb * ((still ? m1 : aUp) - b1);
    const ks: f64 = 1.0 - Math.exp(-dt / (age < 1.0 ? 0.5 : 3.0));
    bs0 += ks * (b0 - bs0); bs1 += ks * (b1 - bs1);
  }
  a0 = aRight - b0; a1 = aUp - b1;

  if (!intent || mode == 1) {
    // double integration, trapezoid rule, with the small drift control
    const ov0: f64 = v0, ov1: f64 = v1;
    const pk: f64 = Math.exp(-dt / pTauE);
    const vk: f64 = Math.exp(-dt / vTauE);
    v0 = v0 * vk + 0.5 * (pa0 + a0) * dt;
    v1 = v1 * vk + 0.5 * (pa1 + a1) * dt;
    if (still && zuptTau > 0) { const z: f64 = Math.exp(-dt / zuptTau); v0 *= z; v1 *= z; }
    pa0 = a0; pa1 = a1;
    if (mode == 1) {                          // previous (v180): anti-windup clamp on velocity, before position is updated
      const vmax: f64 = 0.25;
      v0 = v0 > vmax ? vmax : (v0 < -vmax ? -vmax : v0);
      v1 = v1 > vmax ? vmax : (v1 < -vmax ? -vmax : v1);
    }
    const pks: f64 = still ? Math.exp(-dt / 0.3) : pk;                       // recenter faster while held still
    p0 = p0 * pks + 0.5 * (ov0 + v0) * dt;
    p1 = p1 * pks + 0.5 * (ov1 + v1) * dt;
    roll = roll * pk + rollRate * dt;
    if (mode == 0 && PHP_TAU > 0) {
      const kq: f64 = 1.0 - Math.exp(-dt / PHP_TAU);
      q0 += kq * (p0 - q0); r0 += kq * (q0 - r0); q1 += kq * (p1 - q1); r1 += kq * (q1 - r1);
    }
    active += ((still ? 0.0 : 1.0) - active) * (1.0 - Math.exp(-dt / 0.2));

    if (mode == 1) {
      const pmax: f64 = 1.5 * maxPx / (1000.0 * pxPerMm);
      p0 = p0 > pmax ? pmax : (p0 < -pmax ? -pmax : p0);
      p1 = p1 > pmax ? pmax : (p1 < -pmax ? -pmax : p1);
    } else {
      // intentional motion? one direction for more than 0.3 s with a few mm of travel -- unless it is a vigorous oscillation
      flipStep0(v0, dt); flipStep1(v1, dt);
      // not in the first 1.5 s: the bias is still being learned (warm-up) and the estimate is not trustworthy yet
      const i0: bool = runStep0(v0, dt) && age >= WARMUP_S, i1: bool = runStep1(v1, dt) && age >= WARMUP_S;
      if (i0 || i1) {
        const big: bool = i0 ? (rE0 > INTENT_BIG_M && fc0 < FLIPS_MAX && !(rT0 > INTENT_RUN_S && rE0 > INTENT_RUN_MIN_M))
                             : (rE1 > INTENT_BIG_M && fc1 < FLIPS_MAX && !(rT1 > INTENT_RUN_S && rE1 > INTENT_RUN_MIN_M));
        if (!big && hfRms > HF_VETO) {            // a long one-direction run inside a vigorous oscillation: a shake, not a move
          vetoN += 1; vetoHf = hfRms; vetoRun = i0 ? rT0 : rT1;
          rs0 = 0; rT0 = 0; rE0 = 0; rs1 = 0; rT1 = 0; rE1 = 0;
        } else {
          intent = true; intentT = 0; calmT = 0; resumeT = 0;
          dbgCode = big ? 5 : 1; dbgN += 1; dbgA = i0 ? rT0 : rT1; dbgB = (i0 ? rE0 : rE1) * 1000.0; dbgC = hfRms;
          vi0 = v0; vi1 = v1; pe0 = p0; pe1 = p1;
          b0 = bs0; b1 = bs1;                      // forget the part of the move the fast bias tracker has already learned
          a0 = aRight - b0; a1 = aUp - b1;
          clearShakeEstimate();
        }
      }
    }
  } else {
    // intentional motion: the shake estimate stays zero; track speed only to know when the phone has stopped
    intentT += dt;
    const lk: f64 = Math.exp(-dt / 6.0);
    vi0 = vi0 * lk + 0.5 * (pa0 + a0) * dt;
    vi1 = vi1 * lk + 0.5 * (pa1 + a1) * dt;
    pa0 = a0; pa1 = a1;
    const pl: f64 = Math.exp(-dt / 1.5);
    pe0 = pe0 * pl + vi0 * dt; pe1 = pe1 * pl + vi1 * dt;      // readout only: where the phone is while the shake estimate is cleared
    const sp: f64 = Math.max(Math.abs(vi0), Math.abs(vi1));
    if (sp < CALM_V) calmT += dt; else calmT = 0;
    flipStep0(vi0, dt); flipStep1(vi1, dt);
    if (hfRms > HF_RESUME && Math.max(fc0, fc1) >= 2.0) resumeT += dt; else resumeT = 0;     // oscillating again: energy AND repeated reversals (one deceleration is not a shake)
    // over when the speed estimate is near 0, or when the acceleration has been flat (held still) for 0.25 s: a phone that is not
    // accelerating needs no compensation, and the speed estimate alone can carry a few cm/s of error from the bias that was learned mid-move
    const calm: bool = (calmT >= CALM_S && intentT >= 0.25) || (still && intentT >= 0.4);
    const resumed: bool = resumeT >= HF_RESUME_S;
    if (calm || resumed || intentT > INTENT_MAX_S) {
      endCode = resumed ? 4 : (calm ? 2 : 3); endA = intentT; endB = sp; endC = hfRms;
      intent = false; vi0 = 0; vi1 = 0; calmT = 0; resumeT = 0; pe0 = 0; pe1 = 0;
      clearShakeEstimate();
      if (still && !resumed) { b0 = m0; b1 = m1; a0 = aRight - b0; a1 = aUp - b1; pa0 = a0; pa1 = a1; }   // held still: the short mean IS the bias
      else { still = false; stillFor = 0; }
      if (resumed) { rs0 = 0; rs1 = 0; g = 0.5; }   // oscillation is back: compensate again right away
    }
  }

  // gate: 0 during intentional motion, fades back to 1 afterwards
  if (mode == 1) g = 1.0; else if (intent) g = 0.0; else g += (1.0 - g) * (1.0 - Math.exp(-dt / FADE_IN_S));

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
    const x: f64 = hp0() + v0 * h + 0.5 * a0 * h * h;
    const y: f64 = hp1() + v1 * h + 0.5 * a1 * h * h;
    tx = limX(-gain * x * 1000.0 * pxPerMm);
    ty = limY(gain * y * 1000.0 * pxPerMm);
  }
  const ux: f64 = o0 + g * (tx - t0x), uy: f64 = o1 + g * (ty - t0y);
  // final guard: never beyond the limits (the look-ahead delta is added after the knee)
  const mr: f64 = capPx(limR), ml: f64 = capPx(limL), md: f64 = capPx(limD), mu: f64 = capPx(limU);
  let ox: f64 = ux, oy: f64 = uy;
  ox = ox > mr ? mr : (ox < -ml ? -ml : ox);
  oy = oy > md ? md : (oy < -mu ? -mu : oy);
  clampFlags = 0;
  if (ux > 0.6 * mr || -ux > 0.6 * ml) clampFlags |= 1;       // bit 0: x offset in the soft-knee / limit zone (before the hard guard)
  if (uy > 0.6 * md || -uy > 0.6 * mu) clampFlags |= 2;       // bit 1: y offset in the soft-knee / limit zone
  if (ox != ux) clampFlags |= 4;                              // bit 2: x hard guard acted
  if (oy != uy) clampFlags |= 8;                              // bit 3: y hard guard acted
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
export function estRightMm(): f64 { return (intent ? pe0 : hp0()) * 1000.0; }     // still shows the phone's position while easing
export function estUpMm(): f64 { return (intent ? pe1 : hp1()) * 1000.0; }
export function velRight(): f64 { return intent ? vi0 : v0; }
export function velUp(): f64 { return intent ? vi1 : v1; }
export function biasRight(): f64 { return b0; }
export function biasUp(): f64 { return b1; }
export function isStill(): f64 { return still ? 1.0 : 0.0; }
export function isIntent(): f64 { return intent ? 1.0 : 0.0; }
export function gateValue(): f64 { return g; }
// detector debug. Fired: code 1 = one direction for more than 0.3 s, 5 = more than 12 mm one way without velocity reversals.
// Ended: code 2 = the phone stopped, 3 = 6 s limit, 4 = oscillation resumed (energy and repeated reversals).
export function dbgFireCode(): f64 { return <f64>dbgCode; }
export function dbgCount(): f64 { return <f64>dbgN; }
export function dbgFire1(): f64 { return dbgA; }     // run length s
export function dbgFire2(): f64 { return dbgB; }     // one-direction travel mm
export function dbgFire3(): f64 { return dbgC; }     // shake energy (m/s^2 rms of the >2 Hz part) when it fired
export function dbgEndCode(): f64 { return <f64>endCode; }
export function dbgEnd1(): f64 { return endA; }      // how long the big-move state lasted, s
export function dbgEnd2(): f64 { return endB; }      // speed estimate when it ended, m/s
export function dbgEnd3(): f64 { return endC; }      // shake energy when it ended
export function vetoCount(): f64 { return <f64>vetoN; }
export function vetoShake(): f64 { return vetoHf; }
export function vetoRunS(): f64 { return vetoRun; }
export function shakeEnergy(): f64 { return Math.sqrt(hfVar); }
export function curRunS(): f64 { return Math.max(rT0, rT1); }
