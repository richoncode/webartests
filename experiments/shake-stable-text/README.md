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

## Drift control and what it can't do
Held-still detection (zero velocity, fast recenter, bias relearn), a 1 s bias tracker and velocity leak, a 2 s return to center, anti-windup limits.
This is good for short, quick shakes of a few hertz and a few millimetres. It does not hold the text still indefinitely and is not meant for
walking, tilting, or sustained acceleration (braking). Sensor noise passing through the integrators is the main remaining error.

## Build and test
Rebuild (AssemblyScript 0.28.x):

    npx -y -p assemblyscript@0.28 asc wasm/stabilizer.ts -o stabilizer.wasm -O3 --runtime stub --noAssert

- `node wasm/stabilizer.test.mjs`: core test; known synthetic displacement, prints residual world motion by frequency
- `node wasm/screens.test.mjs`: checks the size table against Apple's published diagonals
- `node wasm/replay-ios.test.mjs [url]`: iOS-style `devicemotion` events from known displacement through the real page in headless Chrome
  (needs `playwright` and Chrome; serve this repo, e.g. `python3 -m http.server 8766`)

Not covered: touch-input offsetting (also in the patent). Unlisted and `noindex` on purpose; no links from the landing page.
