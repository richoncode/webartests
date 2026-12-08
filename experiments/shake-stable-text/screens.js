// iPhone screen-size table for the shake-stable-text demo.
// Every ppi and panel pixel count below is from Apple's published tech specs (see `src`).
// CSS size (what screen.width/height report) is the panel pixel count divided by the display scale
// factor (3 or 2); the Plus-class phones (6s Plus, 7 Plus, 8 Plus) render at 414x736 CSS px onto a
// 1080x1920 panel and the 375x812 group can also be the 12/13 mini (see `alt`).
// CSS px per mm = (CSS diagonal / panel diagonal in px) * ppi / 25.4.
// Apple's "Identify your iPhone model" page (https://support.apple.com/108044) links every model's tech specs.
(function (root) {
  const SPEC = 'https://support.apple.com/';
  const G = (css, dpr, ppi, panel, names, src) => ({ css, dpr, ppi, panel, names, src });
  const MODELS = [
    G([320, 568], 2, 326, [640, 1136], ['iPhone SE (1st generation)'], 'kb/SP738'),
    G([375, 667], 2, 326, [750, 1334], ['iPhone 6s', 'iPhone 7', 'iPhone 8', 'iPhone SE (2nd generation)', 'iPhone SE (3rd generation)'], 'kb/SP726, SP743, SP767, SP820, SP867'),
    G([414, 736], 3, 401, [1080, 1920], ['iPhone 6s Plus', 'iPhone 7 Plus', 'iPhone 8 Plus'], 'kb/SP727, SP744, SP768'),
    G([414, 896], 2, 326, [828, 1792], ['iPhone XR', 'iPhone 11'], 'kb/SP781, SP804'),
    G([375, 812], 3, 458, [1125, 2436], ['iPhone X', 'iPhone XS', 'iPhone 11 Pro'], 'kb/SP770, SP779, SP805'),
    G([414, 896], 3, 458, [1242, 2688], ['iPhone XS Max', 'iPhone 11 Pro Max'], 'kb/SP780, SP806'),
    G([360, 780], 3, 476, [1080, 2340], ['iPhone 12 mini', 'iPhone 13 mini'], 'kb/SP829, SP847'),
    G([390, 844], 3, 460, [1170, 2532], ['iPhone 12', 'iPhone 12 Pro', 'iPhone 13', 'iPhone 13 Pro', 'iPhone 14', 'iPhone 16e', 'iPhone 17e'], 'kb/SP830, SP831, SP851, SP852, SP873; 122208; 126470'),
    G([428, 926], 3, 458, [1284, 2778], ['iPhone 12 Pro Max', 'iPhone 13 Pro Max', 'iPhone 14 Plus'], 'kb/SP832, SP848, SP874'),
    G([393, 852], 3, 460, [1179, 2556], ['iPhone 14 Pro', 'iPhone 15', 'iPhone 15 Pro', 'iPhone 16'], 'kb/SP875, SP901, SP903; 121029'),
    G([430, 932], 3, 460, [1290, 2796], ['iPhone 14 Pro Max', 'iPhone 15 Plus', 'iPhone 15 Pro Max', 'iPhone 16 Plus'], 'kb/SP876, SP902, SP904; 121030'),
    G([402, 874], 3, 460, [1206, 2622], ['iPhone 16 Pro', 'iPhone 17', 'iPhone 17 Pro', 'iPhone 18 Pro'], '121031, 125089, 125090, 148590'),
    G([440, 956], 3, 460, [1320, 2868], ['iPhone 16 Pro Max', 'iPhone 17 Pro Max', 'iPhone 18 Pro Max'], '121032, 125091, 148591'),
    G([420, 912], 3, 460, [1260, 2736], ['iPhone Air'], '125092')
  ];
  // Phones that may report 375x812 but have the smaller 12/13 mini panel (5.4 inch, 476 ppi), rendered at 2.88 panel px per CSS px.
  const ALT_375x812 = G([375, 812], 3, 476, [1080, 2340], ['iPhone 12 mini', 'iPhone 13 mini'], 'kb/SP829, SP847');

  const pxPerMm = g => (Math.hypot(g.css[0], g.css[1]) / Math.hypot(g.panel[0], g.panel[1])) * g.ppi / 25.4;
  function match(sw, sh, dpr) {
    const w = Math.min(sw, sh), h = Math.max(sw, sh), d = Math.round(dpr * 100) / 100;
    const hits = MODELS.filter(g => g.css[0] === w && g.css[1] === h && g.dpr === d);
    if (!hits.length) return null;
    const cands = hits.slice();
    if (w === 375 && h === 812 && d === 3) cands.push(ALT_375x812);
    const vals = cands.map(pxPerMm);
    const ambiguous = cands.length > 1;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    return { candidates: cands.map(g => ({ names: g.names, ppi: g.ppi, pxPerMm: pxPerMm(g), src: g.src })), ambiguous, pxPerMm: ambiguous ? mean : vals[0],
      spreadPct: ambiguous ? 100 * (Math.max(...vals) - Math.min(...vals)) / mean / 2 : 0 };
  }
  const api = { MODELS, ALT_375x812, pxPerMm, match, SPEC };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SCREENS = api;
})(typeof window !== 'undefined' ? window : globalThis);
