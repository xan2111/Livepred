/* Livepred v6.3 unified core: one scheduler/event bus + merged engines.
   Pure helpers are shared app/web. Nothing here places orders or
   changes caps/mirror/kill. Heavy systems are manual-start. */
(function(root){
"use strict";
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const r2=v=>Math.round(v*100)/100;
const finite=v=>v!=null&&isFinite(+v);

// ---- one scheduler + event bus ----
function makeScheduler(opts){
  opts=opts||{}; const tasks=new Map(), listeners=new Map();
  let timer=null,lastTick=0,bootStage=opts.bootStage==null?3:opts.bootStage;
  const nowMs=opts.now||(()=>Date.now());
  function register(name,intervalMs,fn,o){
    o=o||{}; if(!name||typeof fn!=="function")return null;
    const old=tasks.get(name);
    const t={name,intervalMs:Math.max(0,+intervalMs||0),fn,
      manual:!!o.manual,heavy:!!o.heavy,essential:!!o.essential,
      priority:o.priority==null?5:o.priority,stage:o.stage==null?(o.essential?0:2):o.stage,
      last:old?old.last:0,next:old?old.next:0,
      runs:old?old.runs:0,skips:old?old.skips:0,errors:old?old.errors:0,
      lastMs:old?old.lastMs:null,lastError:old?old.lastError:""};
    tasks.set(name,t); return t;
  }
  function runTask(t,at,manual){
    const start=nowMs(); t.last=at; t.next=t.intervalMs?at+t.intervalMs:Infinity;
    try{ const out=t.fn({at,manual:!!manual,scheduler:api});
      if(out&&typeof out.catch==="function")out.catch(e=>{t.errors++;t.lastError=String(e&&e.message||e);});
      t.runs++; t.lastMs=r2(nowMs()-start); return out;
    }catch(e){ t.errors++; t.lastError=String(e&&e.message||e); t.lastMs=r2(nowMs()-start); return null; }
  }
  function tick(at){
    at=at==null?nowMs():at; lastTick=at;
    const hidden=opts.isHidden?!!opts.isHidden():
      (typeof document!=="undefined"&&document.hidden);
    const budget=opts.budgetMs==null?6:opts.budgetMs;
    const start=nowMs(); let ran=0,skipped=0;
    const due=[...tasks.values()].filter(t=>!t.manual&&t.intervalMs>0&&at>=t.next)
      .sort((a,b)=>a.priority-b.priority||a.next-b.next);
    for(const t of due){
      if(t.stage>bootStage){t.skips++;skipped++;t.next=at+Math.min(t.intervalMs,250);continue;}
      if(hidden&&!t.essential){t.skips++;skipped++;t.next=at+Math.min(t.intervalMs,1000);continue;}
      if(t.heavy&&ran>0&&nowMs()-start>budget){t.skips++;skipped++;continue;}
      runTask(t,at,false); ran++;
      if(t.heavy&&nowMs()-start>budget)break;
    }
    return {at,ran,skipped,hidden,tasks:tasks.size};
  }
  function run(name){
    const t=tasks.get(name); if(!t)return null;
    return runTask(t,nowMs(),true);
  }
  function start(){
    if(timer||typeof setInterval==="undefined")return false;
    timer=setInterval(()=>tick(),opts.tickMs||250); return true;
  }
  function stop(){ if(timer&&typeof clearInterval!=="undefined")clearInterval(timer); timer=null; }
  function on(event,fn){ if(!listeners.has(event))listeners.set(event,new Set());
    listeners.get(event).add(fn); return ()=>listeners.get(event).delete(fn); }
  function emit(event,payload){ let n=0;
    for(const fn of [...(listeners.get(event)||[])]){try{fn(payload);n++;}catch(e){}}
    return n; }
  function stats(){ return {tasks:tasks.size,lastTick,running:!!timer,bootStage,
    manual:[...tasks.values()].filter(t=>t.manual).map(t=>t.name),
    rows:[...tasks.values()].map(t=>({name:t.name,intervalMs:t.intervalMs,
      manual:t.manual,heavy:t.heavy,essential:t.essential,stage:t.stage,runs:t.runs,
      skips:t.skips,errors:t.errors,lastMs:t.lastMs,lastError:t.lastError}))}; }
  const api={register,tick,run,start,stop,on,emit,stats,
    setBootStage:n=>{bootStage=Math.max(0,+n||0);return bootStage;},
    bootStage:()=>bootStage,
    has:name=>tasks.has(name),get:name=>tasks.get(name)||null};
  return api;
}

// ---- one candle pass: anatomy once -> seq/chaos/structure/flip ----
function candlePass(candles,opts){
  opts=opts||{}; const K=opts.knowledge||root.LP_KNOW;
  const list=(candles||[]).filter(Boolean).slice(-60);
  if(!K||!K.anatomy||list.length<3)
    return {ok:false,reason:list.length<3?"need 3+ candles":"knowledge unavailable",
      candles:list.length,anatomy:[],seq:null,chaos:null,structure:null,flipRisk:null};
  const trend0=list.length>1?Math.sign(((Array.isArray(list[list.length-1])?list[list.length-1][2]:list[list.length-1].c)-
    (Array.isArray(list[0])?list[0][1]:list[0].o))):0;
  const anatomy=list.map((c,i)=>K.anatomy(c,list[i-1],i?trend0:0)).filter(Boolean);
  const recent=anatomy.slice(-15), seqVals=recent.map(a=>a.strength);
  const sum=seqVals.reduce((s,v)=>s+v,0);
  const half=Math.max(1,Math.floor(seqVals.length/2));
  const early=seqVals.slice(0,half).reduce((s,v)=>s+Math.abs(v),0)/half;
  const late=seqVals.slice(-half).reduce((s,v)=>s+Math.abs(v),0)/half;
  const slope=early>0?r2((late-early)/early):0, dir=Math.sign(sum);
  let phase="cruising";
  if(Math.abs(sum)<25)phase="neutral/chop";
  else if(slope>=0.35)phase="accelerating";
  else if(slope<=-0.35)phase="exhausting";
  else if(seqVals.length>=3&&Math.sign(seqVals[seqVals.length-1])!==dir&&
    Math.abs(seqVals[seqVals.length-1])>30)phase="reversing?";
  const seq={seq:seqVals,sum,slope,phase,dir,last:recent[recent.length-1]||null,
    patterns:recent.flatMap(a=>a.patterns||[]),
    exhaustion:phase==="exhausting"?clamp(Math.round(-slope*100),0,100):0,
    acceleration:phase==="accelerating"?clamp(Math.round(slope*100),0,100):0};
  let flips=0; for(let i=1;i<recent.length;i++)
    if(recent[i].dir&&recent[i-1].dir&&recent[i].dir!==recent[i-1].dir)flips++;
  const wickShare=recent.reduce((s,a)=>s+a.upWickRatio+a.loWickRatio,0)/Math.max(1,recent.length);
  const rangeAvg=recent.reduce((s,a)=>s+a.rangeBps,0)/Math.max(1,recent.length);
  const volPart=opts.sigmaBps>0?clamp(rangeAvg/(opts.sigmaBps*2.2),0,1):0.4;
  const chaosScore=Math.round(clamp(flips/Math.max(1,recent.length-1)*45+wickShare*35+volPart*20,0,100));
  const chaos={score:chaosScore,label:chaosScore>=65?"chaotic":chaosScore>=40?"choppy":"orderly",
    flips,wickShare:r2(wickShare),rangeBps:r2(rangeAvg)};
  const structure=K.structure?K.structure(list):null;
  const forming=opts.forming?K.anatomy(opts.forming,list[list.length-1],dir):seq.last;
  const flipRisk=K.flipRisk?K.flipRisk({anatomy:forming,flowDir:opts.flowDir||0,
    phase,chaos:chaosScore,elapsedFrac:opts.elapsedFrac}):null;
  return {ok:true,candles:list.length,anatomy,seq,chaos,structure,forming,flipRisk,
    passes:1,note:"one anatomy pass feeds Knowledge/Flip/chaos/structure"};
}

// ---- constructed-window Builder (shadow A/B vs template Builder) ----
function constructedBuilder(o){
  o=o||{}; const price=+o.price,strike=+o.strike;
  if(!(price>0)||!(strike>0))return null;
  const elapsed=clamp(Math.round(o.elapsed==null?0:o.elapsed),0,15);
  const left=15-elapsed, sigma=o.sigmaBpsPerMin>0?o.sigmaBpsPerMin:6;
  const cushionBps=(price/strike-1)*10000;
  const mom=(finite(o.mom5Bps)?+o.mom5Bps:0)*0.22+(finite(o.mom15Bps)?+o.mom15Bps:0)*0.08;
  let phaseMult=1;
  if(o.phase==="accelerating")phaseMult=1.25;
  else if(o.phase==="exhausting")phaseMult=0.35;
  else if(o.phase==="reversing?")phaseMult=-0.3;
  else if(o.phase==="neutral/chop")phaseMult=0.45;
  const strengthDrift=finite(o.strengthSum)?clamp(+o.strengthSum/40,-6,6):0;
  const dnaTilt=finite(o.dnaPredUp)?clamp((+o.dnaPredUp-50)/12,-3,3):0;
  const dynTilt=o.dynEnd>0?clamp((o.dynEnd/strike-1)*10000*0.18,-8,8):0;
  const localTilt=o.localEnd>0?clamp((o.localEnd/strike-1)*10000*0.12,-6,6):0;
  const l2Tilt=finite(o.l2Imbalance)?clamp(+o.l2Imbalance*3,-3,3):0;
  const totalDriftBps=clamp(mom*phaseMult,-18,18)+strengthDrift+dnaTilt+dynTilt+localTilt+l2Tilt;
  const chaosW=o.chaos!=null&&o.chaos>=65?1.35:o.chaos!=null&&o.chaos>=40?1.15:1;
  const segments=[]; let px=price;
  for(let i=elapsed;i<15;i++){
    const frac=left? (i-elapsed+1)/left:1;
    const meanRevert=-cushionBps*0.035*(o.phase==="neutral/chop"?1.6:1);
    const segBps=left?totalDriftBps/left+meanRevert:0;
    const open=px, close=px*(1+segBps/10000);
    const wickBps=sigma*chaosW*(0.55+0.25*Math.abs(Math.sin(i*1.7)));
    const hi=Math.max(open,close)*(1+wickBps/20000);
    const lo=Math.min(open,close)*(1-wickBps/20000);
    const label=(close>=open?"up-":"down-")+(Math.abs(segBps)>=sigma*0.8?"large":
      Math.abs(segBps)>=sigma*0.35?"medium":"small");
    segments.push({i,open:r2(open),close:r2(close),high:r2(hi),low:r2(lo),
      label,segBps:r2(segBps),confidence:Math.round(clamp(72-frac*28-(chaosW-1)*35,18,78)),
      source:"constructed"});
    px=close;
  }
  const endBps=(px/strike-1)*10000;
  const halfBps=Math.max(3,sigma*Math.sqrt(Math.max(left,1))*1.28*chaosW);
  const probUp=Math.round(clamp(50+30*Math.tanh((endBps/Math.max(halfBps/1.28,1))*0.7),6,94));
  return {kind:"constructed-builder",shadow:true,elapsed,left,segments,
    path:[r2(price),...segments.map(s=>s.close)],end:r2(px),endBps:r2(endBps),
    lo:r2(px*(1-halfBps/10000)),hi:r2(px*(1+halfBps/10000)),probUp,
    dir:probUp>=53?"UP":probUp<=47?"DOWN":"FLAT",
    why:["cushion "+r2(cushionBps)+"bps","mom damped "+r2(clamp(mom*phaseMult,-18,18))+"bps",
      "phase "+(o.phase||"?")+" x"+phaseMult,"chaos width x"+chaosW],
    note:"constructed from candle/context inputs; shadow A/B vs template Builder, graded vs actual window"};
}
function gradeConstructed(pred,actual){
  if(!pred||!actual)return null;
  const end=+actual.end, strike=+actual.strike;
  if(!(end>0)||!(strike>0))return null;
  const actualUp=end>=strike, predUp=pred.probUp>=50;
  const segRows=Array.isArray(actual.segments)?actual.segments:[];
  let segN=0,segHit=0;
  for(const s of pred.segments||[]){
    const a=segRows.find(x=>x&&x.i===s.i)||segRows[s.i];
    if(!a)continue; const aDir=a.dir!=null?Math.sign(a.dir):
      (a.close!=null&&a.open!=null?Math.sign(a.close-a.open):0);
    if(!aDir)continue; segN++;
    if(aDir===(s.close>=s.open?1:-1))segHit++;
  }
  return {dirHit:predUp===actualUp,endErrBps:r2(Math.abs(end-pred.end)/strike*10000),
    inRange:end>=pred.lo&&end<=pred.hi,segN,segHit,
    segHitPct:segN?Math.round(100*segHit/segN):null};
}
function builderABStats(rows){
  const g=(rows||[]).filter(r=>r&&r.grade);
  const by={};
  for(const kind of ["template","constructed"]){
    const a=g.filter(r=>r.kind===kind);
    by[kind]={n:a.length,
      dirHitPct:a.length?Math.round(100*a.filter(r=>r.grade.dirHit).length/a.length):null,
      maeBps:a.length?r2(a.reduce((s,r)=>s+(r.grade.endErrBps||0),0)/a.length):null,
      segHitPct:(()=>{const n=a.reduce((s,r)=>s+(r.grade.segN||0),0);
        return n?Math.round(100*a.reduce((s,r)=>s+(r.grade.segHit||0),0)/n):null;})()};
  }
  return by;
}

// ---- unified DNA cache: matcher+Builder+Clone share one scan ----
function makeDnaEngine(){
  let cache={key:"",value:null,hits:0,misses:0,scans:0};
  function compute(key,producer){
    if(cache.key===key&&cache.value){cache.hits++;return cache.value;}
    cache.misses++; cache.scans++;
    const value=producer();
    cache={key,value,hits:cache.hits,misses:cache.misses,scans:cache.scans};
    return value;
  }
  return {compute,stats:()=>({key:cache.key,hits:cache.hits,misses:cache.misses,scans:cache.scans}),
    clear:()=>{cache={key:"",value:null,hits:0,misses:0,scans:0};}};
}

// ---- one forecast snapshot + one signal snapshot ----
function forecastSnapshot(parts){
  parts=parts||{};
  const norm=(name,x)=>x?{name,end:finite(x.end)?+x.end:null,
    probUp:finite(x.probUp)?+x.probUp:(finite(x.pUp)?+x.pUp*100:null),
    lo:finite(x.lo)?+x.lo:null,hi:finite(x.hi)?+x.hi:null,
    at:x.at||null,shadow:x.shadow!==false}:null;
  const rows=[norm("preserved",parts.preserved),norm("dynamic",parts.dynamic),
    norm("local",parts.local),norm("next-strike",parts.nextStrike),
    norm("constructed",parts.constructed),norm("template-dna",parts.templateDna)]
    .filter(Boolean);
  const ends=rows.map(r=>r.end).filter(v=>v>0);
  const probs=rows.map(r=>r.probUp).filter(v=>v!=null);
  return {rows,spreadBps:ends.length>1&&parts.strike>0?
      r2((Math.max(...ends)-Math.min(...ends))/parts.strike*10000):null,
    probSpread:probs.length>1?r2(Math.max(...probs)-Math.min(...probs)):null,
    agreeUp:probs.filter(v=>v>=53).length,agreeDown:probs.filter(v=>v<=47).length,
    note:"one forecast engine snapshot; preserved frozen, others shadow/live labeled"};
}
function signalSnapshot(votes,side){
  const rows=(votes||[]).filter(v=>v&&v.name).map(v=>({name:v.name,
    dir:v.dir==="UP"||v.dir===1?"UP":v.dir==="DOWN"||v.dir===-1?"DOWN":null,
    weight:finite(v.weight)?+v.weight:1,detail:v.detail||""}));
  const score=dir=>rows.filter(r=>r.dir===dir).reduce((s,r)=>s+r.weight,0);
  const up=score("UP"),down=score("DOWN");
  const lean=up===down?null:up>down?"UP":"DOWN";
  return {rows,up:r2(up),down:r2(down),lean,
    agree:side?rows.filter(r=>r.dir===side).length:null,
    disagree:side?rows.filter(r=>r.dir&&r.dir!==side).length:null,
    note:"Auto/Oracle/confluence read this one signal bus snapshot"};
}

// ---- one Proof grader registry ----
function makeProofGrader(){
  const graders=new Map(), seen=new Set();
  return {
    register(name,fn){graders.set(name,fn);return name;},
    gradeAll(context){
      const out=[];
      for(const [name,fn] of graders){
        try{ const rows=fn(context)||[];
          for(const row of [].concat(rows)){
            const key=name+"|"+(row&&row.key!=null?row.key:JSON.stringify(row));
            if(seen.has(key))continue; seen.add(key);
            out.push(Object.assign({system:name},row));
          }
        }catch(e){out.push({system:name,error:String(e&&e.message||e)});}
      }
      return out;
    },
    stats:()=>({systems:[...graders.keys()],gradedKeys:seen.size})
  };
}

// ---- graph axis/label plan (lazy viewport cannot stretch/squish) ----
function quantile(sorted,q){
  if(!sorted.length)return null;
  const i=clamp((sorted.length-1)*q,0,sorted.length-1);
  const a=Math.floor(i),b=Math.ceil(i);
  return sorted[a]+(sorted[b]-sorted[a])*(i-a);
}
function graphAxisPlan(o){
  o=o||{}; const prices=(o.prices||[]).filter(v=>finite(v)&&+v>0).map(Number)
    .sort((a,b)=>a-b);
  const anchors=(o.anchors||[]).filter(v=>finite(v)&&+v>0).map(Number);
  const fallback=anchors[0]||prices[0]||1;
  let lo=prices.length?quantile(prices,0.02):fallback;
  let hi=prices.length?quantile(prices,0.98):fallback;
  if(prices.length){lo=Math.min(lo,prices[0]);hi=Math.max(hi,prices[prices.length-1]);}
  for(const a of anchors){lo=Math.min(lo,a);hi=Math.max(hi,a);}
  if(!(hi>lo)){const pad=Math.max(fallback*0.0004,1);lo=fallback-pad;hi=fallback+pad;}
  const visLo=prices.length?prices[0]:lo,visHi=prices.length?prices[prices.length-1]:hi;
  const center=anchors.length?anchors.reduce((s,v)=>s+v,0)/anchors.length:(lo+hi)/2;
  const maxSpanPct=o.maxSpanPct==null?1.1:o.maxSpanPct;
  const yz=o.yz==null?1:+o.yz;
  if(yz>=1&&(hi-lo)/center*100>maxSpanPct){
    const half=center*maxSpanPct/100/2; lo=center-half;hi=center+half;
  }
  // Occupancy floor: visible action fills >=45% unless user zoomed out.
  if(yz>=1&&visHi>visLo&&(visHi-visLo)/(hi-lo)<0.45){
    const need=(visHi-visLo)/0.45, c=(visLo+visHi)/2;
    lo=c-need/2;hi=c+need/2;
    for(const a of anchors){lo=Math.min(lo,a);hi=Math.max(hi,a);}
  }
  const pad=(hi-lo)*0.08; lo-=pad;hi+=pad;
  const labels=[]; const seen=new Set();
  for(let i=0;i<=4;i++){
    const p=lo+(hi-lo)*i/4, text="$"+Math.round(p).toLocaleString("en-US");
    if(seen.has(text))continue; seen.add(text);
    labels.push({p:r2(p),text,frac:i/4});
  }
  const timeLabels=[]; const tSeen=new Set();
  if(o.t0!=null&&o.t1!=null&&o.t1>o.t0){
    const stepMin=Math.max(1,Math.round((o.t1-o.t0)/60/4)),step=stepMin*60;
    for(let t=Math.ceil(o.t0/step)*step;t<o.t1;t+=step){
      const d=new Date(t*1000);
      const text=d.toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit"});
      if(tSeen.has(text))continue; tSeen.add(text);
      timeLabels.push({t,text,frac:(t-o.t0)/(o.t1-o.t0)});
    }
  }
  return {yMin:r2(lo),yMax:r2(hi),visLo:r2(visLo),visHi:r2(visHi),
    occupancy:hi>lo?r2((visHi-visLo)/(hi-lo)*100):null,
    spanPct:r2((hi-lo)/center*100),labels,timeLabels,
    lazyViewport:o.lazyViewport!==false,
    note:"axis from visible prices+anchors only; labels unique/full"};
}

const scheduler=makeScheduler({bootStage:0}); // staged boot: core first, modules stage 2
const dnaEngine=makeDnaEngine();
const proofGrader=makeProofGrader();
const api={version:"6.3.0",makeScheduler,scheduler,candlePass,
  constructedBuilder,gradeConstructed,builderABStats,makeDnaEngine,dnaEngine,
  forecastSnapshot,signalSnapshot,makeProofGrader,proofGrader,graphAxisPlan,
  manualHeavy:["self-check","dna-scan","backfill","audit","sync"]};
if(typeof module!=="undefined"&&module.exports)module.exports=api;
root.LP_CORE=api;
if(typeof document!=="undefined")scheduler.start();
})(typeof window!=="undefined"?window:globalThis);
