// Recorder: Record / Stop / Copy / Copy compressed, auto-stop at 15 s, clipboard fallback. Usage: node wasm/record.test.mjs [url]
import { chromium } from 'playwright';
import fs from 'fs';
const base = process.argv.find((a, i) => i > 1 && a.startsWith('http')) || 'http://localhost:8766/experiments/shake-stable-text/';
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
let ok = true; const rep = (p, n, i = '') => { ok = ok && p; console.log((p ? 'PASS ' : 'FAIL ') + n + (i ? '\n   ' + i : '')); };
const out = '/workspace/shake-stable-text/shots-rec';
async function page(theme, blockClipboard = false) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IOS_UA, colorScheme: theme });
  await ctx.addInitScript((blk) => {
    window.DeviceMotionEvent = window.DeviceMotionEvent || function () {}; window.DeviceMotionEvent.requestPermission = () => Promise.resolve('granted');
    if (blk) { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('blocked')) } }); }
  }, blockClipboard);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto(base, { waitUntil: 'networkidle' }); await p.waitForTimeout(500);
  return { p, errs, ctx };
}
const sensors = (p) => p.evaluate(() => { let n = 0; setInterval(() => { const t = n++ / 60; const ev = new Event('devicemotion'); const a = 4 * Math.sin(2 * Math.PI * 4.5 * t);
  Object.defineProperties(ev, { acceleration: { value: { x: -a, y: 0.6 * a, z: 0.1 } }, accelerationIncludingGravity: { value: { x: -a, y: 9.8, z: 0 } }, rotationRate: { value: { alpha: 0, beta: 1, gamma: 0 } }, interval: { value: 1 / 60 } }); window.dispatchEvent(ev); }, 1000 / 60); });

for (const theme of ['dark', 'light']) {
  const { p, errs } = await page(theme);
  await p.tap('#startBtn'); await p.waitForTimeout(300); await sensors(p);
  const vis = await p.locator('#recBtn').isVisible();
  rep(vis, `[${theme}] Record button is visible in the Sensor check card`);
  await p.click('#recBtn'); await p.waitForTimeout(3000);
  const mid = await p.evaluate(() => document.getElementById('recStatus').textContent + ' | ' + document.getElementById('recBtn').textContent);
  rep(/Recording… \d+\.\d s left · \d+ sensor events · \d+ frames/.test(mid) && /Stop/.test(mid), `[${theme}] countdown and sample counts while recording`, mid);
  await p.locator('#diagCard').screenshot({ path: `${out}/recording-${theme}.png` });
  await p.waitForTimeout(13000);
  const done = await p.evaluate(() => document.getElementById('recStatus').textContent);
  rep(/Recording finished \(15 s\)/.test(done), `[${theme}] auto-stops at 15 s`, done);
  await p.click('#copyBtn'); await p.waitForTimeout(600);
  const st = await p.evaluate(() => document.getElementById('recStatus').textContent);
  const txt = await p.evaluate(() => document.getElementById('recText').value);
  rep(/^Copied [\d.]+ KB/.test(st), `[${theme}] Copy reports "Copied N KB"`, st);
  const L = txt.split('\n');
  rep(L[0].startsWith('# SSTREC1 algo=') && /pxPerMm=/.test(L[0]) && /scaleSource=/.test(L[0]) && /dpr=/.test(L[0]) && /wasm=/.test(L[0]) && /theme=/.test(L[0]) && /ua=/.test(L[0]), `[${theme}] header has version, algorithm, settings, px/mm + source, DPR, build ids, theme, UA`, L[0].slice(0, 260));
  const ev = L.slice(L.indexOf('[events]') + 1, L.indexOf('# frames: t_ms,est_right_mm,est_up_mm,vel_right_m/s,vel_up_m/s,bias_right_m/s2,bias_up_m/s2,offset_x_px,offset_y_px,clamp_flags,held_still,move_detector,samples_this_frame,horizon_ms,limits_l/r/u/d_px'));
  const fr = L.slice(L.indexOf('[frames]') + 1, L.indexOf('[end]'));
  rep(ev.length > 800 && ev[5].split(',').length === 14, `[${theme}] events stream: ${ev.length} rows x 14 columns`, ev[5]);
  rep(fr.length > 800 && fr[5].split(',').length === 15, `[${theme}] frames stream: ${fr.length} rows x 15 columns`, fr[5]);
  rep(errs.length === 0, `[${theme}] no page errors`, JSON.stringify(errs));
  fs.writeFileSync(`/tmp/rb2/rec-${theme}.txt`, txt);
  await p.locator('#recBox').screenshot({ path: `${out}/copied-${theme}.png` });
}
{ // clipboard blocked -> fallback textarea + Select all
  const { p } = await page('dark', true);
  await p.tap('#startBtn'); await p.waitForTimeout(300); await sensors(p);
  await p.click('#recBtn'); await p.waitForTimeout(2500); await p.click('#recBtn'); await p.waitForTimeout(400);
  await p.click('#copyBtn'); await p.waitForTimeout(400);
  const r = await p.evaluate(() => ({ st: document.getElementById('recStatus').textContent, ta: getComputedStyle(document.getElementById('recText')).display, sel: getComputedStyle(document.getElementById('recSelRow')).display, len: document.getElementById('recText').value.length }));
  rep(/clipboard was blocked/i.test(r.st) && r.ta !== 'none' && r.sel !== 'none' && r.len > 1000, 'clipboard failure shows the selectable text and Select all', JSON.stringify(r).slice(0, 300));
}
console.log(ok ? 'ALL PASS' : 'SOME FAILED'); await b.close(); process.exit(ok ? 0 : 1);
