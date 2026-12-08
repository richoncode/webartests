// Browser replay for big moves, slow pushes and the edge clamp. iOS-style devicemotion events generated from a KNOWN
// device displacement go through the real page (real wasm core) in headless Chrome.
// Usage: node wasm/replay-moves.test.mjs [url]
import { chromium } from 'playwright';
import { makeShake } from './vigorous.mjs';
const base=process.argv.find((a,i)=>i>1&&a.startsWith('http'))||'http://localhost:8766/experiments/shake-stable-text/';
const IOS_UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
async function run(c){
  const land=!!c.land;
  const ctx=await b.newContext({viewport:land?{width:844,height:390}:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,userAgent:IOS_UA});
  await ctx.addInitScript((c)=>{
    window.DeviceMotionEvent=window.DeviceMotionEvent||function(){}; window.DeviceMotionEvent.requestPermission=()=>Promise.resolve('granted');
    if(c.land){Object.defineProperty(screen.orientation,'angle',{get:()=>90});}
  },c);
  const p=await ctx.newPage(); const errs=[]; p.on('pageerror',e=>errs.push(e.message)); p.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
  await p.goto(base,{waitUntil:'networkidle'}); await p.waitForTimeout(600);
  if(c.algo) await p.click(`#algoSeg button[data-algo=${c.algo}]`);
  await p.tap('#startBtn'); await p.waitForTimeout(300);
  const r=await p.evaluate(async(c)=>{
    const TAU=2*Math.PI, layer=document.getElementById('layer'), scr=layer.parentElement;
    const pxmm=parseFloat(document.getElementById('scVal').textContent);
    const mj=s=>s<=0?0:s>=1?1:10*s**3-15*s**4+6*s**5;
    const pos=c.series?(t=>{const i=Math.min(c.series.pos.length-1,Math.max(0,Math.round(t*1000)));return c.series.pos[i];}):new Function('t','return ('+c.posSrc+')')();
    const accAt=c.series?(t=>{const i=Math.min(c.series.acc.length-1,Math.max(0,Math.round(t*1000)));return c.series.acc[i];}):null;
    let seed=4242;const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296};const gs=()=>Math.sqrt(-2*Math.log(rnd()+1e-12))*Math.cos(TAU*rnd());
    const th=(c.land?90:0)*Math.PI/180, ca=Math.cos(th), sa=Math.sin(th), sgn=-1;
    const nextFrame=()=>new Promise(r=>requestAnimationFrame(t=>r(t)));
    const rows=[]; let prev=await nextFrame(), minMargin=1e9;
    for(let n=0;n*(1/60)<c.sec;n++){
      const t=n/60, h=1e-3;
      const a=accAt?accAt(t):(pos(t+h)-2*pos(t)+pos(t-h))/(h*h);
      const r=c.axis==='x'?a:0, u=c.axis==='y'?a:0;
      const dx=r*ca+u*sa, dy=-r*sa+u*ca;
      const ev=new Event('devicemotion');
      Object.defineProperties(ev,{
        acceleration:{value:{x:sgn*(dx+0.03+0.005*gs()),y:sgn*(dy-0.03+0.005*gs()),z:sgn*0.005*gs()}},
        accelerationIncludingGravity:{value:{x:0,y:9.8,z:0}},
        rotationRate:{value:{alpha:0,beta:0,gamma:0}},interval:{value:1/60}});
      window.dispatchEvent(ev); const ts=ev.timeStamp;
      const now=await nextFrame();
      const m=new DOMMatrixReadOnly(getComputedStyle(layer).transform);
      // containment: union of the text blocks vs the frame (the .screen), in CSS px
      const s=scr.getBoundingClientRect(); let l=1e9,tp=1e9,rr=-1e9,bt=-1e9;
      for(const ch of layer.children){const q=ch.getBoundingClientRect();l=Math.min(l,q.left);tp=Math.min(tp,q.top);rr=Math.max(rr,q.right);bt=Math.max(bt,q.bottom);}
      const margin=Math.min(l-s.left,s.right-rr,tp-s.top,s.bottom-bt);
      minMargin=Math.min(minMargin,margin);
      rows.push({t,det:document.getElementById('roDet').textContent,dv:pos(t+Math.max(0,(now-ts)/1000)+1/60)*1000,ox:m.m41/pxmm,oy:m.m42/pxmm,margin,intent:document.getElementById('roStill').textContent});
    }
    return {pxmm,rows,minMargin};
  },c);
  await ctx.close();
  return {r,errs};
}
let ok=true; const fails=[]; const rep=(pass,name,info)=>{ok=ok&&pass;if(!pass)fails.push(name);console.log((pass?'PASS ':'FAIL ')+name+'\n   '+info);};
const mjs='const mj=s=>s<=0?0:s>=1?1:10*s**3-15*s**4+6*s**5;';
// 1. single big move and stop
{
  const D=0.05,T=0.4,t0=2;
  const x=await run({axis:'x',sec:7,posSrc:`(()=>{${mjs}return t=>${D}*mj((t-${t0})/${T});})()`});
  const o=x.r.rows.map(q=>({t:q.t,o:q.ox})); let first=0,cross=0,minO=0,maxO=0;
  for(const q of o){minO=Math.min(minO,q.o);maxO=Math.max(maxO,q.o);if(!first&&Math.abs(q.o)>0.3)first=Math.sign(q.o);else if(first&&Math.sign(q.o)===-first&&Math.abs(q.o)>0.1)cross=Math.max(cross,Math.abs(q.o));}
  const tail=Math.max(...o.filter(q=>q.t>t0+T+1.5).map(q=>Math.abs(q.o)));
  rep(cross===0&&tail<0.5&&x.errs.length===0&&x.r.minMargin>=-0.6,'5 cm move in 0.4 s then stop: never crosses zero, back under 0.5 mm within 1.5 s, stays in frame',
   `offset range ${minO.toFixed(1)}..${maxO.toFixed(1)} mm (moved text opposite the move, first sign ${first}); largest opposite-side excursion ${cross.toFixed(2)} mm; max |offset| after 1.5 s: ${tail.toFixed(2)} mm; min margin to frame edge ${x.r.minMargin.toFixed(1)} px; errors ${JSON.stringify(x.errs)}`);
}
// 2. slow push, 3 s
{
  const D=0.20,T=3,t0=2;
  const x=await run({axis:'x',sec:7,posSrc:`(()=>{${mjs}return t=>${D}*mj((t-${t0})/${T});})()`});
  const mx=Math.max(...x.r.rows.map(q=>Math.abs(q.ox)));
  rep(mx<5&&x.r.minMargin>=-0.6&&x.errs.length===0,'20 cm slow push over 3 s: text stays near center, never hits the edge',`max |offset| ${mx.toFixed(1)} mm (device moved 200 mm); min margin to frame edge ${x.r.minMargin.toFixed(1)} px`);
}
// 3. 4 Hz shake still compensated (after the changes)
{
  const A=0.002,f=4;
  const x=await run({axis:'x',sec:15,posSrc:`(()=>{const sm=x=>x<=0?0:x>=1?1:x*x*x*(x*(6*x-15)+10);return t=>t<1?0:${A}*sm((t-1)/1.5)*Math.sin(${2*Math.PI*f}*(t-1));})()`});
  const rows=x.r.rows.filter(q=>q.t>9); const pk=Math.max(...rows.map(q=>Math.abs(q.ox)));
  // text offset should be about +A (opposite of device) -> residual = rms(dev+off)/rms(dev) approximately from amplitude
  let sd=0,sw=0;for(const q of rows){const dev=q.dv;sd+=dev*dev;sw+=(dev+q.ox)**2;}
  const resid=100*Math.sqrt(sw/sd);
  if(process.env.DBG)console.log(rows.slice(0,24).map(q=>(A*1000*Math.sin(2*Math.PI*f*(q.t-1))).toFixed(2)+'/'+q.ox.toFixed(2)).join(' '));
  rep(resid<30&&x.errs.length===0,'4 Hz, 2 mm shake still compensated (judged at the moment the frame is visible: age of newest sample + one frame)',`residual ${resid.toFixed(0)}% of device motion (Off = 100%); text offset peak ${pk.toFixed(1)} mm; shake estimate never flagged big move: ${rows.every(q=>!/big move/.test(q.intent))}`);
}
// 4. extreme input: stays inside the frame, portrait and landscape
for(const land of (process.env.QUICK?[]:[false,true])){
  for(const ax of ['x','y']){
    const x=await run({land,axis:ax,sec:8,posSrc:`t=>t<1?0:0.03*Math.min(1,(t-1)/1.5)*Math.sin(${2*Math.PI*3}*(t-1))+(t>4&&t<6?0.4*((t-4)**2)/2:0)`});
    const mo=Math.max(...x.r.rows.map(q=>Math.max(Math.abs(q.ox),Math.abs(q.oy))));
    rep(x.r.minMargin>=-0.6&&x.errs.length===0,`extreme input on ${ax} (30 mm 3 Hz shake + 0.4 m/s² push), ${land?'landscape 844×390':'portrait 390×844'}: text stays inside its frame`,`max |offset| ${mo.toFixed(1)} mm; min margin to the frame edge ${x.r.minMargin.toFixed(1)} px (≥ 0 = inside)`);
  }
}

// 5. vigorous irregular hand shake through the real page: the detector must not fire, residual at or under the v180 algorithm's
{
  const rmm=a=>{const mu=a.reduce((s,x)=>s+x,0)/a.length;return Math.sqrt(a.reduce((s,x)=>s+(x-mu)**2,0)/a.length)};
  const res={new:[],v180:[]}; let fired=0,bigRows=0,tot=0,errs=[];
  for(const seed of [1,2,3]){
    const sh=makeShake(seed,{sec:15}); const N=15000, pos=new Array(N), acc=new Array(N);
    for(let i=0;i<N;i++){pos[i]=sh.pos(i/1000);acc[i]=sh.acc(i/1000);}
    for(const algo of ['v180','new']){
      const x=await run({axis:'x',sec:13,algo,series:{pos,acc},posSrc:'0'}); errs=errs.concat(x.errs);
      const rows=x.r.rows.filter(q=>q.t>3); const D=rows.map(q=>q.dv), Wd=rows.map(q=>q.dv+q.ox);
      res[algo].push(100*rmm(Wd)/rmm(D));
      if(algo==='new'){ for(const q of rows){tot++; if(/BIG MOVE now/.test(q.det))bigRows++;} fired+=/Never fired/.test(rows[rows.length-1].det)?0:1; }
    }
  }
  const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
  rep(bigRows===0&&fired===0&&mean(res.new)<=mean(res.v180)+5&&errs.length===0,'vigorous irregular shake (3-6 Hz, 2-6 m/s² peaks, sway), 3 seeds × 13 s: detector never fires; new residual not above v180 (3 seeds only: within +5 points noise; the 24-seed core test asserts <=)',
    `residual (world motion as % of device motion, page margins apply): v180 ${res.v180.map(v=>v.toFixed(0)).join('/')} mean ${mean(res.v180).toFixed(0)}%; new ${res.new.map(v=>v.toFixed(0)).join('/')} mean ${mean(res.new).toFixed(0)}%; rows in big-move state ${bigRows}/${tot}; runs where the detector had fired ${fired}; errors ${JSON.stringify(errs)}`);
}
console.log(ok?'ALL PASS':'SOME FAILED: '+fails.join('; '));
await b.close();
process.exit(ok?0:1);
