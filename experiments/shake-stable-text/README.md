# Shake-stable text (WebAssembly)

Browser remake of the idea in **US 9,990,003 B2**, "Motion effect reduction for displays and touch input"
(inventor Richard St. Clair Bailey, assignee Microsoft Technology Licensing, LLC):
integrate accelerometer data to estimate how far the device shifted, then shift the rendered screen the opposite way.

- `index.html`: page, sensor reading (DeviceMotion), controls, desktop shake simulation (JavaScript)
- `wasm/stabilizer.ts`: stabilizer core in AssemblyScript (high-pass, double integration, threshold gate, soft clamp, gyro roll)
- `stabilizer.wasm`: built output, committed so the static site needs no build step

Rebuild (AssemblyScript 0.28.x):

    npx -y -p assemblyscript@0.28 asc wasm/stabilizer.ts -o stabilizer.wasm -O3 --runtime stub --noAssert

Check the core headlessly: `node wasm/stabilizer.test.mjs`

Not covered: touch-input offsetting (also in the patent). Unlisted and `noindex` on purpose; no links from the landing page.
