// Replay test (physical units): iOS-style devicemotion events generated from a KNOWN device displacement go through the
// real page (real wasm core, real screen-scale lookup) in headless Chrome. Usage: node wasm/replay-ios.test.mjs [--quick] [url]
import { chromium } from 'playwright';
const base=process.argv.find((a,i)=>i>1&&a.startsWith('http'))||'http://localhost:8766/experiments/shake-stable-text/';
const quick=process.argv.includes('--quick');
const IOS_UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
async function runCase(c){
  const ctx=await b.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,userAgent:c.ua==='android'?undefined:IOS_UA});
  await ctx.addInitScript((c)=>{
    window.DeviceMotionEvent=window.DeviceMotionEvent||function(){}; window.DeviceMotionEvent.requestPermission=()=>Promise.resolve('granted');
    if(c.angle){Object.defineProperty(screen.orientation,'angle',{get:()=>c.angle});}
    if(c.calib){localStorage.setItem('shakeStable.cal.v1',JSON.stringify({pxPerMm:c.calib,refMm:85.6,lo:390,hi:844,dpr:3,ts:Date.now()}));}
  },c);
  const p=await ctx.newPage(); const errs=[]; p.on('pageerror',e=>errs.push(e.message)); p.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
  await p.goto(base,{waitUntil:'networkidle'}); await p.waitForTimeout(600);
  if(c.dirNormal) await p.click('#dirSeg button[data-dir=normal]');
  if(c.predOff){ await p.click('#advCard > summary'); await p.click('#modeSeg button[data-mode=manual]'); await p.click('#predSeg button[data-pred=off]'); }
  await p.tap('#startBtn'); await p.waitForTimeout(300);
  const pre=await p.evaluate(()=>({scale:document.getElementById('scVal').textContent,model:document.getElementById('scModel').textContent}));
  const r=await p.evaluate(async(c)=>{
    const TAU=2*Math.PI, layer=document.getElementById('layer');
    const pxmm=parseFloat(document.getElementById('scVal').textContent);
    const A=c.ampMm/1000, om=TAU*c.f, rest=1, ramp=1.5, T=c.sec;
    const sm=x=>x<=0?0:x>=1?1:x*x*x*(x*(6*x-15)+10);
    const P=t=>t<rest?0:A*sm((t-rest)/ramp)*Math.sin(om*(t-rest));       // screen-axis displacement, metres
    let seed=4242;const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296};const gs=()=>Math.sqrt(-2*Math.log(rnd()+1e-12))*Math.cos(TAU*rnd());
    const th=(c.angle||0)*Math.PI/180, ca=Math.cos(th), sa=Math.sin(th);
    const sgn=c.ua==='android'?1:-1;
    const nextFrame=()=>new Promise(r=>requestAnimationFrame(t=>r(t)));
    const rows=[]; let prev=await nextFrame();
    for(let n=0;n*(1/60)<T;n++){
      const t=n/60, h=1e-3;
      const a=(P(t+h)-2*P(t)+P(t-h))/(h*h);                              // true acceleration along the screen axis (m/s^2)
      const r=c.axis==='x'?a:0, u=c.axis==='y'?a:0;                       // screen right / up
      const dx=r*ca+u*sa, dy=-r*sa+u*ca;                                  // into the phone's own axes (inverse screen rotation)
      const ev=new Event('devicemotion');
      Object.defineProperties(ev,{
        acceleration:{value:{x:sgn*(dx+c.bias+c.noise*gs()),y:sgn*(dy-c.bias+c.noise*gs()),z:sgn*c.noise*gs()}},
        accelerationIncludingGravity:{value:{x:0,y:9.8,z:0}},
        rotationRate:{value:{alpha:0,beta:0,gamma:0}},
        interval:{value:1/60}});
      window.dispatchEvent(ev);
      const ts=ev.timeStamp;
      const now=await nextFrame();                                        // the page's frame callback ran just before this one, with this same timestamp
      const m=new DOMMatrixReadOnly(getComputedStyle(layer).transform);
      const hVis=Math.max(0,(now-ts)/1000)+1/60;                          // modelled display latency: age of newest sample + one frame
      if(t>rest+c.settle){
        const off=c.axis==='x'?m.m41:m.m42;
        const dT=P(t)*1000*pxmm, dV=P(t+hVis)*1000*pxmm;                  // device displacement along the screen axis, px: at the sample time / when the frame is visible
        // world position of the text along the axis: x: device right + offset right; y: device up - offset down
        rows.push({dev:dT,world:c.axis==='x'?dT+off:dT-off,devV:dV,worldV:c.axis==='x'?dV+off:dV-off,off});
      }
    }
    const rms=a=>{const mu=a.reduce((s,x)=>s+x,0)/a.length;return Math.sqrt(a.reduce((s,x)=>s+(x-mu)**2,0)/a.length)};
    const dev=rows.map(r=>r.dev),wor=rows.map(r=>r.world),off=rows.map(r=>r.off),devV=rows.map(r=>r.devV),worV=rows.map(r=>r.worldV);
    // regression slope of text offset on device displacement: exactly -1 would be perfect cancellation (gain 1.0)
    const md=dev.reduce((s,x)=>s+x,0)/dev.length, mo=off.reduce((s,x)=>s+x,0)/off.length;
    let nu=0,de=0;for(let i=0;i<dev.length;i++){nu+=(dev[i]-md)*(off[i]-mo);de+=(dev[i]-md)**2;}
    return {pxmm,n:rows.length,devRMS:rms(dev),worldRMS:rms(wor),residualPct:100*rms(wor)/rms(dev),residualVisPct:100*rms(worV)/rms(devV),slope:(c.axis==='x'?1:-1)*nu/de,
      still:document.getElementById('roStill').textContent,dirApplied:document.getElementById('dDir').textContent,
      events:document.getElementById('dEvents').textContent,sim:document.getElementById('simBtn').getAttribute('aria-pressed')};
  },c);
  await ctx.close();
  return {pre,r,errs};
}
const base0={ampMm:2,bias:0.03,noise:0.005,sec:15,settle:8,axis:'x',ua:'ios'};
const freqs=quick?[3,5]:[2,3,4,5,6];
const table=[]; let ok=true; const fails=[];
console.log('Residual motion of the text in world space, % of device motion (2 mm swing, iPhone UA, sensor offset 0.03 m/s², noise 0.005 m/s², 60 Hz, steady state 9+ s after the shake starts; Off = 100%)');
console.log('freq | algorithm only (zero latency) | with display latency (~25-33 ms), look-ahead off | with display latency, look-ahead auto');
for(const f of freqs){
  const a=await runCase({...base0,f,predOff:true}), c=await runCase({...base0,f});
  table.push({f,ideal:a.r.residualPct,lat:a.r.residualVisPct,auto:c.r.residualVisPct});
  console.log(String(f).padStart(2)+' Hz |           '+a.r.residualPct.toFixed(0).padStart(3)+'%               |              '+a.r.residualVisPct.toFixed(0).padStart(3)+'%                            |        '+c.r.residualVisPct.toFixed(0).padStart(3)+'%     (slope '+a.r.slope.toFixed(2)+', errors '+JSON.stringify(a.errs.concat(c.errs))+')');
  if(!(a.r.residualPct<=25)){ok=false;fails.push(f+' Hz algorithm-only residual '+a.r.residualPct.toFixed(0)+'%');}
  if(!(c.r.residualVisPct<=a.r.residualVisPct+3||c.r.residualVisPct<=30)){ok=false;fails.push(f+' Hz look-ahead did not help: '+c.r.residualVisPct.toFixed(0)+'% vs '+a.r.residualVisPct.toFixed(0)+'%');}
  if(a.errs.length||c.errs.length){ok=false;fails.push('page errors');}
}
console.log('');
const extra=[
 {name:'Landscape (screen angle 90): device moves along screen-right -> text moves left (expected slope ≈ -pxmm·0.9)',c:{...base0,f:4,angle:90,predOff:true},expect:r=>r.slope<-0.8&&r.slope>-1.1},
 {name:'Vertical: device moves up -> text moves down',c:{...base0,f:4,axis:'y',predOff:true},expect:r=>r.slope<-0.8&&r.slope>-1.1},
 {name:'Android-style sign (no inversion)',c:{...base0,f:4,ua:'android',predOff:true},expect:r=>r.slope<-0.8&&r.slope>-1.1},
 {name:'CONTROL: Direction forced Normal on iPhone -> text moves WITH the phone (positive slope)',c:{...base0,f:4,dirNormal:true,predOff:true},expect:r=>r.slope>0.8},
 {name:'Card calibration 8.00 px/mm overrides the table (offset in px scales with it)',c:{...base0,f:4,calib:8,predOff:true},expect:(r,pre)=>Math.abs(r.pxmm-8)<0.01&&r.residualPct<25&&/calibration/i.test(pre.model)}
];
for(const e of extra){
  const x=await runCase(e.c); const pass=e.expect(x.r,x.pre)&&x.errs.length===0; ok=ok&&pass; if(!pass)fails.push(e.name);
  console.log((pass?'PASS ':'FAIL ')+e.name);
  console.log('   scale '+x.r.pxmm+' · slope(offset px per device px, -1 = exact) '+x.r.slope.toFixed(2)+' · residual '+x.r.residualPct.toFixed(0)+'% · '+x.r.dirApplied+' · '+x.pre.scale+' · '+x.pre.model.slice(0,90));
}
console.log(ok?'ALL PASS':'SOME FAILED: '+fails.join('; '));
await b.close();
