// Light/Dark toggle test: defaults to prefers-color-scheme, saved in localStorage, every visible text has >= 4.5:1 contrast
// in both modes (page, phone mocks, red reference line + caption, Sensor check, Screen size, calibration overlay, Advanced, popout).
// Usage: node wasm/theme.test.mjs [url] [shotDir]
import { chromium } from 'playwright';
const base=process.argv.find((a,i)=>i>1&&a.startsWith('http'))||'http://localhost:8766/experiments/shake-stable-text/';
const shotDir=process.argv.find((a,i)=>i>1&&a.startsWith('/'))||null;
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
let ok=true; const fails=[]; const rep=(p,n,i='')=>{ok=ok&&p;if(!p)fails.push(n);console.log((p?'PASS ':'FAIL ')+n+(i?'\n   '+i:''));};
const contrast=()=>{
  // parse any computed css color (rgb(), rgba(), color(srgb ...)) into [r,g,b,a] 0..255
  const parse=c=>{let m=c.match(/^rgba?\(([^)]+)\)/);if(m){const v=m[1].split(/[ ,\/]+/).filter(Boolean).map(parseFloat);return [v[0],v[1],v[2],v[3]===undefined?1:v[3]];}
    m=c.match(/^color\(srgb ([^)]+)\)/);if(m){const v=m[1].split(/[ \/]+/).filter(Boolean).map(parseFloat);return [v[0]*255,v[1]*255,v[2]*255,v[3]===undefined?1:v[3]];}return null;};
  const lum=([r,g,b])=>{const f=x=>{x/=255;return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4);};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
  const over=(top,bot)=>{const a=top[3];return [top[0]*a+bot[0]*(1-a),top[1]*a+bot[1]*(1-a),top[2]*a+bot[2]*(1-a),1];};
  const bgOf=el=>{const chain=[];for(let e=el;e;e=e.parentElement)chain.push(e);let bg=[255,255,255,1];let grad=false;
    for(let i=chain.length-1;i>=0;i--){const cs=getComputedStyle(chain[i]);const c=parse(cs.backgroundColor);if(cs.backgroundImage&&cs.backgroundImage!=='none')grad=true;if(c&&c[3]>0)bg=over(c,bg);}return {bg,grad};};
  const bad=[];let n=0;
  const vis=el=>{const r=el.getBoundingClientRect();if(r.width<1||r.height<1)return false;for(let e=el;e;e=e.parentElement){const cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden')return false;}return true;};
  for(const el of document.querySelectorAll('body *')){
    if(['SCRIPT','STYLE','SVG'].includes(el.tagName))continue;
    let has=false;for(const nd of el.childNodes)if(nd.nodeType===3&&nd.textContent.trim())has=true;
    if(!has||!vis(el))continue;
    if(el.disabled||el.closest('button:disabled'))continue;   // inactive controls (dimmed on purpose, exempt in WCAG 1.4.3)
    const cs=getComputedStyle(el);const fg0=parse(cs.color);const {bg,grad}=bgOf(el);if(grad)continue;
    const fg=over([fg0[0],fg0[1],fg0[2],fg0[3]*(parseFloat(cs.opacity)||1)],bg);
    const L1=lum(fg),L2=lum(bg),r=(Math.max(L1,L2)+0.05)/(Math.min(L1,L2)+0.05);n++;
    if(r<4.5)bad.push((el.id?'#'+el.id:el.tagName.toLowerCase()+(el.className&&typeof el.className==='string'?'.'+el.className.split(' ')[0]:''))+' "'+el.textContent.trim().slice(0,28)+'" '+r.toFixed(2));
  }
  // non-text: the dashed reference line against the phone screen, and the phone bezel against the page
  const rl=document.querySelector('.refline'),scr=document.querySelector('.screen');
  const lineC=parse(getComputedStyle(rl).borderTopColor),o=parseFloat(getComputedStyle(rl).opacity);
  const sb=parse(getComputedStyle(scr).backgroundColor);const lc=over([lineC[0],lineC[1],lineC[2],lineC[3]*o],sb);
  const rr=(Math.max(lum(lc),lum(sb))+0.05)/(Math.min(lum(lc),lum(sb))+0.05);
  return {n,bad,lineRatio:rr};
};
async function openAll(p){
  await p.evaluate(()=>{document.querySelectorAll('details').forEach(d=>d.open=true);const cs=document.getElementById('pickBox');if(cs)cs.style.display='';});
}
// 1. default follows the system setting, nothing saved yet
for(const scheme of ['dark','light']){
  const ctx=await b.newContext({viewport:{width:1100,height:1500},colorScheme:scheme});
  const p=await ctx.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));p.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
  await p.goto(base,{waitUntil:'networkidle'});await p.waitForTimeout(500);
  const th=await p.evaluate(()=>({t:document.documentElement.getAttribute('data-theme'),saved:localStorage.getItem('shakeStable.theme.v1'),pressed:[...document.querySelectorAll('#themeSeg button')].filter(x=>x.getAttribute('aria-pressed')==='true').map(x=>x.dataset.theme)}));
  rep(th.t===scheme&&th.saved===null&&th.pressed.join()===scheme,`system ${scheme}: page starts ${scheme}, toggle shows ${scheme}, nothing saved yet`,JSON.stringify(th));
  await ctx.close();
}
// 2. toggle, persistence, contrast in both modes
const ctx=await b.newContext({viewport:{width:1100,height:1500},colorScheme:'dark'});
const p=await ctx.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));p.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
await p.goto(base,{waitUntil:'networkidle'});await p.waitForTimeout(500);
await p.click('#simBtn');await p.waitForTimeout(2500);
for(const mode of ['light','dark']){
  await p.click(`#themeSeg button[data-theme=${mode}]`);await p.waitForTimeout(250);
  await openAll(p);await p.waitForTimeout(150);
  const r=await p.evaluate(contrast);
  rep(r.bad.length===0&&r.lineRatio>=3,`${mode}: all ${r.n} visible text elements >= 4.5:1; red reference line vs phone screen ${r.lineRatio.toFixed(1)}:1 (>= 3)`,r.bad.length?'LOW: '+r.bad.join('; '):'');
  if(shotDir){await p.screenshot({path:`${shotDir}/theme-${mode}-full.png`,fullPage:true});}
  // popout
  await p.evaluate(()=>document.querySelector('.info').scrollIntoView({block:'center'}));
  await p.hover('.info');await p.waitForTimeout(250);
  const pr=await p.evaluate(contrast);
  rep(pr.bad.length===0,`${mode}: popout readable`,pr.bad.join('; '));
  if(shotDir)await p.screenshot({path:`${shotDir}/theme-${mode}-popout.png`});
  await p.mouse.move(5,5);
  // calibration overlay
  await p.evaluate(()=>{const b=document.getElementById('calBtn');if(b)b.click();});await p.waitForTimeout(300);
  const ov=await p.evaluate(()=>getComputedStyle(document.getElementById('calOv')).display);
  if(ov!=='none'){
    const cr=await p.evaluate(contrast);
    rep(cr.bad.length===0,`${mode}: calibration overlay readable`,cr.bad.join('; '));
    if(shotDir)await p.screenshot({path:`${shotDir}/theme-${mode}-calibration.png`});
    await p.click('#calCancel');
  }else rep(false,`${mode}: calibration overlay opened`,'calBtn did not open it');
}
// 3. saved choice wins over the system setting after reload
await p.click('#themeSeg button[data-theme=light]');
await p.reload({waitUntil:'networkidle'});await p.waitForTimeout(400);
let st=await p.evaluate(()=>({t:document.documentElement.getAttribute('data-theme'),saved:localStorage.getItem('shakeStable.theme.v1')}));
rep(st.t==='light'&&st.saved==='light','light chosen on a dark system: still light after reload (saved)',JSON.stringify(st));
await p.click('#themeSeg button[data-theme=dark]');await p.reload({waitUntil:'networkidle'});await p.waitForTimeout(400);
st=await p.evaluate(()=>({t:document.documentElement.getAttribute('data-theme'),saved:localStorage.getItem('shakeStable.theme.v1')}));
rep(st.t==='dark'&&st.saved==='dark','dark chosen: dark after reload',JSON.stringify(st));
rep(errs.length===0,'no page errors',JSON.stringify(errs));
await ctx.close();
// 4. phone-size screenshots in both modes
if(shotDir){
  for(const mode of ['light','dark']){
    const c2=await b.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,colorScheme:mode});
    const q=await c2.newPage();await q.goto(base,{waitUntil:'networkidle'});await q.waitForTimeout(400);
    await q.tap('#simBtn');await q.waitForTimeout(2200);await q.screenshot({path:`${shotDir}/theme-${mode}-phone.png`,fullPage:true});await c2.close();
  }
}
console.log(ok?'ALL PASS':'SOME FAILED: '+fails.join('; '));
await b.close();process.exit(ok?0:1);
