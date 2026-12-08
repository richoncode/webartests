// Algorithm switch + detector debug line. Usage: node wasm/algo.test.mjs [url]
import { chromium } from 'playwright';
const base=process.argv.find((a,i)=>i>1&&a.startsWith('http'))||'http://localhost:8766/experiments/shake-stable-text/';
const IOS_UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
let ok=true;const rep=(p,n,i='')=>{ok=ok&&p;console.log((p?'PASS ':'FAIL ')+n+(i?'\n   '+i:''));};
const ctx=await b.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,userAgent:IOS_UA});
await ctx.addInitScript(()=>{window.DeviceMotionEvent=window.DeviceMotionEvent||function(){};window.DeviceMotionEvent.requestPermission=()=>Promise.resolve('granted');});
const p=await ctx.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));
await p.goto(base,{waitUntil:'networkidle'});await p.waitForTimeout(500);
const pressed=()=>p.evaluate(()=>[...document.querySelectorAll('#algoSeg button')].filter(x=>x.getAttribute('aria-pressed')==='true').map(x=>x.dataset.algo).join());
rep(await pressed()==='new','default algorithm is "Shake + move detect (new)"');
await p.click('#algoSeg button[data-algo=v180]');
rep(await pressed()==='v180'&&await p.evaluate(()=>localStorage.getItem('shakeStable.algo.v1'))==='v180','switching to Previous (v180) is shown and saved');
await p.reload({waitUntil:'networkidle'});await p.waitForTimeout(400);
rep(await pressed()==='v180','Previous (v180) is still selected after reload');
await p.click('#algoSeg button[data-algo=new]');
// a 5 cm move: the debug line must say why it fired, and the readouts must still show the phone while easing
await p.tap('#startBtn');await p.waitForTimeout(300);
const r=await p.evaluate(async()=>{
  const mj=s=>s<=0?0:s>=1?1:10*s**3-15*s**4+6*s**5, P=t=>0.05*mj((t-2)/0.4);
  const nf=()=>new Promise(r=>requestAnimationFrame(r));let det='',moved=[],stillTxt='';
  for(let n=0;n<60*5;n++){const t=n/60,h=1e-4,a=(P(t+h)-2*P(t)+P(t-h))/(h*h);const ev=new Event('devicemotion');
    Object.defineProperties(ev,{acceleration:{value:{x:-(a+0.03),y:0.03,z:0}},accelerationIncludingGravity:{value:{x:0,y:9.8,z:0}},rotationRate:{value:{alpha:0,beta:0,gamma:0}},interval:{value:1/60}});
    window.dispatchEvent(ev);await nf();
    const d=document.getElementById('roDet').textContent;if(/BIG MOVE now/.test(d)&&!det)det=d;
    if(/BIG MOVE now/.test(d)){moved.push(document.getElementById('roMove').textContent);stillTxt=document.getElementById('roStill').textContent;}}
  return {det,moved:moved.slice(-8),final:document.getElementById('roDet').textContent,stillTxt};});
rep(/fired by (one direction for more than 0\.3 s|more than 12 mm one way)/.test(r.det)&&/run [\d.]+ s, travel [\d.]+ mm, shake energy [\d.]+/.test(r.det),'debug line says which condition fired and the values',r.det);
rep(r.moved.some(m=>/[1-9]\d?\.\d mm (right|left)/.test(m)),'Device moved keeps showing the phone while the text eases (not 0.0 mm)',r.moved.join(' | '));
rep(/Last fired by/.test(r.final)&&/ended because the phone stopped/.test(r.final),'after the move the line says why it ended',r.final);
rep(r.stillTxt.startsWith('big move'),'shake level cell shows big move while easing',r.stillTxt);
rep(errs.length===0,'no page errors',JSON.stringify(errs));
console.log(ok?'ALL PASS':'SOME FAILED');await b.close();process.exit(ok?0:1);
