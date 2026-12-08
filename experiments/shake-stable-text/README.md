# Shake-stable text (WebAssembly)

Browser remake of the idea in **US 9,990,003 B2**, "Motion effect reduction for displays and touch input"
(inventor Richard St. Clair Bailey, assignee Microsoft Technology Licensing, LLC):
integrate accelerometer data to estimate how far the device shifted, then shift the rendered screen the opposite way.

**Physical mode (default, "Physical (auto)")**: the estimate is in real units. Gravity-free acceleration is rotated into the screen's
directions with `screen.orientation.angle`, integrated twice in WebAssembly into a displacement in millimetres, converted to CSS px with the
phone's real screen density, and the text is shifted by exactly the opposite distance (gain 1.0). The phone's x/y axes always lie in the screen
plane, so tilt does not change the in-plane acceleration; only the screen rotation turns the axes.

- `index.html`: page, sensor reading (DeviceMotion), controls, readouts, card calibration, desktop shake simulation (JavaScript)
- `screens.js`: iPhone size table (pixel densities from Apple's tech specs) and the lookup on `screen.width`, `screen.height`, `devicePixelRatio`
- `wasm/stabilizer.ts`: estimator in AssemblyScript (bias tracker, trapezoid double integration, held-still detection, leaks, look-ahead, limit)
- `stabilizer.wasm`: built output, committed so the static site needs no build step

## Screen size (CSS px per mm), in priority order
1. Credit-card calibration (ISO/IEC 7810 ID-1, 85.60 × 53.98 mm), stored in `localStorage`, ignored if the screen size or pixel ratio changes.
2. iPhone table, CSS px per mm = (CSS diagonal / panel diagonal in px) × ppi / 25.4, with ppi and panel pixels from Apple's tech specs.
3. Assumed default (6.0 px/mm on touch screens, 96 px per inch otherwise), labelled as an assumption in the page.

Models in the table (Apple tech-spec pages are indexed at https://support.apple.com/108044; `kb/SPxxx` = https://support.apple.com/kb/SPxxx):

| CSS size @ scale | ppi | Models | Apple tech specs |
|---|---|---|---|
| 320×568 @2× | 326 | iPhone SE (1st generation) | kb/SP738 |
| 375×667 @2× | 326 | iPhone 6s, iPhone 7, iPhone 8, iPhone SE (2nd generation), iPhone SE (3rd generation) | kb/SP726, SP743, SP767, SP820, SP867 |
| 414×736 @3× | 401 | iPhone 6s Plus, iPhone 7 Plus, iPhone 8 Plus | kb/SP727, SP744, SP768 |
| 414×896 @2× | 326 | iPhone XR, iPhone 11 | kb/SP781, SP804 |
| 375×812 @3× | 458 | iPhone X, iPhone XS, iPhone 11 Pro | kb/SP770, SP779, SP805 |
| 414×896 @3× | 458 | iPhone XS Max, iPhone 11 Pro Max | kb/SP780, SP806 |
| 360×780 @3× | 476 | iPhone 12 mini, iPhone 13 mini | kb/SP829, SP847 |
| 390×844 @3× | 460 | iPhone 12, iPhone 12 Pro, iPhone 13, iPhone 13 Pro, iPhone 14, iPhone 16e, iPhone 17e | kb/SP830, SP831, SP851, SP852, SP873; 122208; 126470 |
| 428×926 @3× | 458 | iPhone 12 Pro Max, iPhone 13 Pro Max, iPhone 14 Plus | kb/SP832, SP848, SP874 |
| 393×852 @3× | 460 | iPhone 14 Pro, iPhone 15, iPhone 15 Pro, iPhone 16 | kb/SP875, SP901, SP903; 121029 |
| 430×932 @3× | 460 | iPhone 14 Pro Max, iPhone 15 Plus, iPhone 15 Pro Max, iPhone 16 Plus | kb/SP876, SP902, SP904; 121030 |
| 402×874 @3× | 460 | iPhone 16 Pro, iPhone 17, iPhone 17 Pro, iPhone 18 Pro | 121031, 125089, 125090, 148590 |
| 440×956 @3× | 460 | iPhone 16 Pro Max, iPhone 17 Pro Max, iPhone 18 Pro Max | 121032, 125091, 148591 |
| 420×912 @3× | 460 | iPhone Air | 125092 |
| 375×812 @3× | 476 | iPhone 12 mini, iPhone 13 mini | kb/SP829, SP847 |

Also: the 12/13 mini may report 375×812 instead of 360×780; the page then lists both candidates and asks. Not in the table: iPad, iPhone Duo,
iPhones before the 6s, iPhones using Display Zoom.

## Drift control, big moves, edges, and what it can't do
**Shake drift control:** held-still detection (zero velocity, fast recenter, bias relearn), a 1 s bias tracker and velocity leak, a 2 s return to center.

**Big moves (why the text used to be thrown to the other side):** the three leaky stages above (bias tracker, velocity leak, position leak) together act like
a second-order high-pass filter. After a step-like move such a filter must undershoot and cross zero, so when the phone stopped the estimate rebounded
to the other side (5 cm in 0.4 s: -33.7 mm then +9.8 mm unclamped; with an 8 mm cap it was pinned at -7.9 mm then +7.9 mm for about 2 s). The anti-windup
clamps were not the cause. So a linear filter cannot do both. The core detects deliberate motion on the estimated velocity and then clears the shake estimate,
forgets the part of the move the fast bias tracker already learned, and lets the text offset ease to 0 along a plain exponential (0.25 s time constant: monotonic,
no overshoot). It ends when the phone has stopped (speed below 25 mm/s for 0.2 s), after 6 s, or at once when oscillation returns; then compensation fades in over about 0.35 s.

**What counts as a deliberate move (PR #181 got this wrong):** PR #181 also fired on "more than 12 mm travel in one direction", which a vigorous hand shake satisfies
every half swing (a 4 Hz, 6 m/s2 shake swings about 19 mm), so on a real phone it fired, cleared the estimate, and stayed off. Now: (1) the estimated velocity keeps one
direction for more than 0.3 s with at least 3 mm of travel, and the oscillating part of the acceleration (acceleration minus its 2 Hz low-pass, rms over 0.4 s) is not above
0.5 m/s2, or (2) more than 12 mm one way with no velocity reversals in the last 0.5 s (a shake reverses every 80-170 ms). Not in the first 1.5 s after a reset (the bias is still being
learned). Ending: also at once when the oscillating energy is above 0.5 m/s2 and the velocity has reversed at least twice within 0.5 s for 0.15 s. During a deliberate move the
"Device moved" and "Swing" readouts keep showing the phone (a leaky integral of the tracked velocity). The page shows why the detector fired (condition and values).
During a vigorous shake (energy 0.8-2.0 m/s2 blends in) the bias tracker slows to 3x and the velocity and position leaks tighten (to 0.3 s and 0.3 s), because the mean of a hard irregular
shake wanders by more than the shake is wide. Known limit: shakes slower than about 1.7 Hz count as deliberate moves and are not compensated; moves slow enough to be
only partly detected (2 cm in 1 s, 5 cm in 1.5 s) still show one small rebound, bounded by the margin (worst 4.6 mm in a 2-20 cm, 0.25-2.5 s sweep).

**Algorithm switch:** "Previous (v180)" runs the PR #180 estimator (velocity and position clamps, no move detection) with the same edge limits; "Shake + move detect (new)" is the default.
It is remembered in localStorage (`shakeStable.algo.v1`).

**Edges:** the page measures how far the text block can move on each side before it touches its frame and passes that to the core (`setLimits`).
The offset is linear up to 60% of the limit, bends smoothly (tanh) to the limit, and is hard-guarded at it. Roll and enlarged text are not part of the margin.

It is not meant for walking, tilting, or sustained acceleration (braking). Sensor noise passing through the integrators is the main remaining error.

## Light / Dark
A Light/Dark toggle sits at the top right. It starts from `prefers-color-scheme`, follows the system until you choose, and then the choice is saved in
`localStorage` (`shakeStable.theme.v1`). The phone mocks follow the theme (paper screen in light, dark screen in dark); the red reference line and caption have their own per-theme colors.

## Recorder (Record / Copy) and box-side replay

The **Sensor check** card has **● Record (15 s)**, **Copy recording** and **Copy compressed** buttons.

- **Record** captures up to 15 s and stops by itself (countdown and sample counts are shown). Tap it again to stop early.
- **Events stream** (`[events]`): every `devicemotion` event with the arrival time, the event `timeStamp`, the raw `interval`, the dt the page used, `acceleration` x/y/z, `accelerationIncludingGravity` x/y/z, `rotationRate` α/β/γ and the screen angle. Raw device axes.
- **Frames stream** (`[frames]`): one row per animation frame with the estimated displacement (mm), velocity, bias, the offset applied to the text (px), clamp flags, held-still and move-detector state, how many sensor events were consumed, the look-ahead and the frame limits.
- **Header** (`# SSTREC1 ...`): algorithm mode, all settings and sliders, px/mm and its source, DPR, screen size, theme, user agent and short SHA-256 ids of the wasm and the page. A second comment line holds the core's internal state at the moment Record was tapped, so a replay can start from the same state.
- Sizes: 15 s at 60 Hz is about 150 KB as plain text. **Copy compressed** is the same text gzip-compressed and base64 encoded (about 37 KB), between `SSTREC1-GZIP-BASE64-BEGIN` / `-END` markers. Copy uses `navigator.clipboard.writeText`; if that is blocked (iOS Safari), the text is shown in a selectable box with **Select all**.

Replay on the box:

```
node wasm/replay-recording.mjs recording.txt
```

It accepts the plain text or the compressed variant (and chat quoting such as leading `> `). It feeds the recorded raw events through the WebAssembly core twice, once in "Shake + move detect (new)" and once in "Previous (v180)", with the settings and limits from the recording, and prints for each: offset rms, slow drift of the offset, the share of time the offset was in the knee/limit zone, and move-detector firings. It then checks that the core reproduces the page's recorded outputs for the algorithm that was recorded and reports the mismatch.

## Slow-drift guard in the new mode (from the first real iPhone recording)

A real 4 Hz hand shake recorded on an iPhone (`recordings/rec001-2026-12-07-v180.txt.gz`) showed the pinning is estimator drift, not real slow hand motion: 94% of the acceleration energy is at 3-6 Hz, but the position estimate carried far more slow content (below 0.3 Hz, tens of mm unclamped) than the shake itself, because small slow acceleration errors (gravity separation, bias tracker ripple) are integrated twice. In **Shake + move detect (new)** the core now subtracts a slow low-pass (two 0.3 s stages) from the position estimate, but only once that slow part exceeds 1.5 mm (full effect at 4 mm), so ordinary shakes are untouched. **Previous (v180)** is unchanged.

`node wasm/real-recording.test.mjs` replays every real recording: v180 must reproduce the page, and the new mode must stay out of the limit zone much more than v180.

## Real recordings archive

Every real iPhone recording is kept gzipped in `recordings/` with an index (`recordings/index.json`, see `recordings/README.md`). Add new ones with `node wasm/add-recording.mjs <file> "<motion>"`; `node wasm/analyze-recordings.mjs [--before old.wasm]` prints spectrum, stalls, time pinned and residuals across the set. The second recording (rec002, a faster 5-6 Hz tremor with a slow sway, recorded in v180 mode) was a held-out test of the slow-drift guard: the new mode was pinned in y 0% of the time (v180: 36%) and in the x frame limit 15% (v180: 84%).

## Build and test
Rebuild (AssemblyScript 0.28.x):

    npx -y -p assemblyscript@0.28 asc wasm/stabilizer.ts -o stabilizer.wasm -O3 --runtime stub --noAssert

- `node wasm/stabilizer.test.mjs`: core test; known synthetic displacement, prints residual world motion by frequency
- `node wasm/screens.test.mjs`: checks the size table against Apple's published diagonals
- `node wasm/replay-moves.test.mjs [url]`: through the real page: 5 cm move and stop (no crossing, back under 0.5 mm within 1.5 s), slow 20 cm push, 4 Hz residual, extreme input stays inside the frame in portrait and landscape, vigorous irregular hand shake (`wasm/vigorous.mjs`: 3-6 Hz, 2-6 m/s2 peaks, sway) with the detector never firing and a residual at or under v180's
- `node wasm/theme.test.mjs [url] [shotDir]`: default follows the system setting, choice is saved, every visible text has at least 4.5:1 contrast in both themes (disabled controls exempt); writes screenshots to shotDir
- `node wasm/replay-ios.test.mjs [url]`: iOS-style `devicemotion` events from known displacement through the real page in headless Chrome
  (needs `playwright` and Chrome; serve this repo, e.g. `python3 -m http.server 8766`)

Not covered: touch-input offsetting (also in the patent). Unlisted and `noindex` on purpose; no links from the landing page.
