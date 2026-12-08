// Checks the iPhone size table against Apple's published numbers. Run: node wasm/screens.test.mjs
import { createRequire } from 'module';
import path from 'path'; import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const S = require(path.join(path.dirname(fileURLToPath(import.meta.url)), '../screens.js'));
const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
// Apple's "Identify your iPhone model" footnote gives the display diagonal measured as a standard rectangle.
const APPLE_DIAG_IN = { 'iPhone 12 mini': 5.42, 'iPhone X': 5.85, 'iPhone 16e': 6.06, 'iPhone 14': 6.06, 'iPhone 11': 6.06, 'iPhone XR': 6.06, 'iPhone 16': 6.12, 'iPhone 15 Pro': 6.12, 'iPhone 14 Pro': 6.12, 'iPhone 17': 6.27, 'iPhone 16 Pro': 6.27, 'iPhone 11 Pro Max': 6.46, 'iPhone XS Max': 6.46, 'iPhone Air': 6.55, 'iPhone 14 Plus': 6.68, 'iPhone 12 Pro Max': 6.68, 'iPhone 16 Plus': 6.69, 'iPhone 15 Plus': 6.69, 'iPhone 17 Pro Max': 6.86, 'iPhone 16 Pro Max': 6.86 };
let worst = 0;
for (const g of S.MODELS.concat([S.ALT_375x812])) {
  const diagFromPpi = Math.hypot(g.panel[0], g.panel[1]) / g.ppi;
  for (const n of g.names) if (APPLE_DIAG_IN[n]) {
    const e = 100 * Math.abs(diagFromPpi - APPLE_DIAG_IN[n]) / APPLE_DIAG_IN[n]; worst = Math.max(worst, e);
    assert(e < 1.0, n + ': diagonal from ppi ' + diagFromPpi.toFixed(2) + ' in vs Apple ' + APPLE_DIAG_IN[n] + ' in');
  }
  const px = S.pxPerMm(g);
  console.log(String(g.css.join('x') + ' @' + g.dpr + 'x').padEnd(14) + String(g.ppi + ' ppi').padEnd(9) + (px.toFixed(3) + ' css px/mm').padEnd(18) + g.names.join(', '));
  assert(px > 5 && px < 7.5 || g.ppi < 340, 'sanity ' + g.names[0]);
}
console.log('largest difference between ppi-derived diagonal and Apple’s published diagonal: ' + worst.toFixed(2) + '%');
const m = S.match(393, 852, 3); assert(m && !m.ambiguous && Math.abs(m.pxPerMm - 6.04) < 0.02, '393x852 match');
const a = S.match(375, 812, 3); assert(a.ambiguous && a.candidates.length === 2, '375x812 must be flagged ambiguous');
assert(S.match(412, 915, 2.625) === null, 'unknown phone must not match');
assert(S.match(852, 393, 3).pxPerMm === m.pxPerMm, 'landscape reports must match too');
console.log('ok');
