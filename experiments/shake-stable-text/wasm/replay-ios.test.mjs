// Replay test: iOS-style devicemotion events through the real page code in headless Chrome.
import { chromium } from 'playwright';
const base=process.argv[2]||'http://localhost:8766/experiments/shake-stable-text/';
const IOS_UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
const TAU=2*Math.PI;
const cases=[
 {name:'A  iOS: acceleration present, interval in SECONDS (0.0167), sign inverted, 2 Hz 1.0 m/s2', f:2, acc:1.0, accNull:false, interval:1/60, invert:true},
 {name:'B  iOS: acceleration NULL -> accelerationIncludingGravity, interval seconds, inverted, 4 Hz 2.0 m/s2', f:4, acc:2.0, accNull:true, interval:1/60, invert:true},
 {name:'C  iOS: acceleration present, interval in ms (16.7), inverted, 6 Hz 3.0 m/s2', f:6, acc:3.0, accNull:false, interval:16.7, invert:true},
 {name:'D  small hand shake: 3 Hz 0.5 m/s2, seconds interval, inverted', f:3, acc:0.5, accNull:false, interval:1/60, invert:true},
 {name:'F  CONTROL: iOS UA but Direction forced Normal -> text must move WITH the phone (positive corr)', f:4, acc:2.0, accNull:false, interval:1/60, invert:true, forceNormal:true, expectPos:true},
 {name:'E  non-iOS UA, spec-sign (Android-like) 4 Hz 2 m/s2, interval ms', f:4, acc:2.0, accNull:false, interval:16.7, invert:false, ua:'android'},
];
let allOk=true;
for(const c of cases){
  const ctx=await b.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,userAgent:c.ua==='android'?undefined:IOS_UA});
  await ctx.addInitScript(()=>{ window.DeviceMotionEvent=window.DeviceMotionEvent||function(){}; window.DeviceMotionEvent.requestPermission=()=>Promise.resolve('granted'); });
  const p=await ctx.newPage();
  const errs=[];p.on('pageerror',e=>errs.push(e.message));
  await p.goto(base,{waitUntil:'networkidle'});
  await p.waitForTimeout(800);
  const pre=await p.evaluate(()=>({sim:document.getElementById('simBtn').getAttribute('aria-pressed'),perm:document.getElementById('dPerm').textContent}));
  if(c.forceNormal) await p.click('#dirSeg button[data-dir=normal]');
  await p.tap('#startBtn'); await p.waitForTimeout(400);
  const result=await p.evaluate(async(c)=>{
    const TAU=2*Math.PI, ppm=Math.min(screen.width,screen.height)/0.065;
    const layer=document.getElementById('layer');
    const samples=[]; const t0=performance.now(); let n=0;
    // true device displacement along screen-right: x(t)=A sin(wt), A=acc/w^2 ; reported acceleration = x''(t)
    const A=c.acc/Math.pow(TAU*c.f,2);
    // deterministic replay: one event per animation frame; read the applied offset after the page has consumed it
    const nextFrame=()=>new Promise(r=>requestAnimationFrame(()=>r()));
    for(n=0;n<60*5;){
      const t=n/60; n++;
      const ax=-c.acc*Math.sin(TAU*c.f*t);          // true accel along +x (spec sign)
      const ay=0.2*c.acc*Math.sin(TAU*(c.f+0.7)*t+1);
      const g={x:0,y:6.9,z:6.9};                    // typical reading-pose gravity, spec sign
      const sgn=c.invert?-1:1;
      const ev=new Event('devicemotion');
      Object.defineProperties(ev,{
        acceleration:{value:c.accNull?null:{x:sgn*ax,y:sgn*ay,z:0}},
        accelerationIncludingGravity:{value:{x:sgn*(ax+g.x),y:sgn*(ay+g.y),z:sgn*g.z}},
        rotationRate:{value:{alpha:0,beta:0,gamma:0}},
        interval:{value:c.interval}});
      window.dispatchEvent(ev);
      await nextFrame();
      const m=new DOMMatrixReadOnly(getComputedStyle(layer).transform);
      if(t>2.0) samples.push({t,off:m.m41,truePx:A*Math.sin(TAU*c.f*t)*ppm});
    }
    const rms=a=>{const m=a.reduce((s,x)=>s+x,0)/a.length;return Math.sqrt(a.reduce((s,x)=>s+(x-m)*(x-m),0)/a.length);};
    const off=samples.map(s=>s.off), tr=samples.map(s=>s.truePx);
    // correlation of applied offset with TRUE device motion, searched over small lags (harness timing is rAF-quantised)
    const corrAt=(lag)=>{const o=[],t=[];for(let i=0;i<off.length;i++){const j=i+lag;if(j<0||j>=off.length)continue;o.push(off[i]);t.push(tr[j]);}
      const mo=o.reduce((s,x)=>s+x,0)/o.length, mt=t.reduce((s,x)=>s+x,0)/t.length;let num=0,d1=0,d2=0;
      for(let i=0;i<o.length;i++){num+=(o[i]-mo)*(t[i]-mt);d1+=(o[i]-mo)**2;d2+=(t[i]-mt)**2;}return num/Math.sqrt(d1*d2);};
    let best=c.expectPos?-2:2,bestLag=0;for(let lag=0;lag<=3;lag++){const c0=corrAt(lag);if(c.expectPos?c0>best:c0<best){best=c0;bestLag=lag;}}
    const num=best,d1=1,d2=1;
    return {n:samples.length,offRMS:rms(off),devRMS:rms(tr),corr:best,lag:bestLag,
      diag:{events:document.getElementById('dEvents').textContent,field:document.getElementById('dField').textContent,dir:document.getElementById('dDir').textContent,rate:document.getElementById('dRate').textContent,verdict:document.getElementById('dVerdict').textContent},
      sim:document.getElementById('simBtn').getAttribute('aria-pressed'),view:document.getElementById('viewSingle').getAttribute('aria-pressed'),
      startHidden:getComputedStyle(document.getElementById('startBox')).display};
  },c);
  const ok=(c.expectPos?result.corr>0.7:result.corr<-0.7) && result.offRMS>0.5*result.devRMS && result.offRMS<2*result.devRMS && result.sim==='false' && result.diag.events!=='0';
  allOk=allOk&&ok&&errs.length===0;
  console.log((ok?'PASS ':'FAIL ')+c.name);
  console.log('   corr(offset, true device motion)=',result.corr.toFixed(2),' (lag '+result.lag+' frames) offset RMS',result.offRMS.toFixed(1),'px vs device RMS',result.devRMS.toFixed(1),'px; sim after start:',result.sim,'; single view:',result.view);
  console.log('   diag:',JSON.stringify(result.diag),'errs',errs);
  if(c===cases[1]) await p.screenshot({path:'/workspace/shake-stable-text/replay-live-diag.png'});
  await ctx.close();
}
console.log(allOk?'ALL PASS':'SOME FAILED');
await b.close();
