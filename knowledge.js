/* Livepred v6.1 Market Knowledge Framework (shadow-first).
   Candle anatomy as graded features, not hard rules. Pure functions are
   shared verbatim by Android app + web-lite (parity). Nothing here can
   place orders, change caps, or touch real-money paths. Predictive
   influence is OFF by default; only conservative stand-down guards
   (veto/late) may block paper Auto, each with its own toggle. */
(function (root) {
  "use strict";
  const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
  const r2=v=>Math.round(v*100)/100;
  // ---- candle anatomy ----
  function anatomy(c, prev, trendDir) {
    // c: {o,c,h,l} or [t,o,c,h,l]
    const o=Array.isArray(c)?+c[1]:+c.o, cl=Array.isArray(c)?+c[2]:+c.c;
    let h=Array.isArray(c)?+c[3]:+c.h, l=Array.isArray(c)?+c[4]:+c.l;
    if(!(o>0)||!(cl>0)) return null;
    h=h>0?Math.max(h,o,cl):Math.max(o,cl); l=l>0?Math.min(l,o,cl):Math.min(o,cl);
    const range=Math.max(1e-9,h-l), body=Math.abs(cl-o);
    const upWick=h-Math.max(o,cl), loWick=Math.min(o,cl)-l;
    const dir=cl>o?1:cl<o?-1:0;
    const bodyRatio=body/range, closePos=(cl-l)/range;
    // strength -100..100: signed body share weighted by close position
    const strength=Math.round(dir*(bodyRatio*70+Math.abs(closePos-0.5)*60)*(body>0?1:0));
    const bps=v=>r2(v/o*10000);
    const pats=[];
    if(bodyRatio<=0.1){
      if(loWick/range>=0.6&&upWick/range<=0.15)pats.push("dragonfly-doji");
      else if(upWick/range>=0.6&&loWick/range<=0.15)pats.push("gravestone-doji");
      else if(upWick/range>=0.3&&loWick/range>=0.3)pats.push("spinning-top");
      else pats.push("doji");
    } else if(bodyRatio<=0.35&&upWick/range>=0.25&&loWick/range>=0.25)pats.push("spinning-top");
    const longLo=loWick>=2*Math.max(body,range*0.05)&&upWick/range<=0.2;
    const longUp=upWick>=2*Math.max(body,range*0.05)&&loWick/range<=0.2;
    if(longLo&&bodyRatio>0.08)pats.push(trendDir>0?"hanging-man":"hammer");
    if(longUp&&bodyRatio>0.08)pats.push(trendDir>0?"shooting-star":"inverted-hammer");
    if(prev){
      const po=Array.isArray(prev)?+prev[1]:+prev.o, pc=Array.isArray(prev)?+prev[2]:+prev.c;
      const ph=Array.isArray(prev)?+prev[3]:+prev.h, pl=Array.isArray(prev)?+prev[4]:+prev.l;
      if(po>0&&pc>0){
        if(dir>0&&pc<po&&cl>=po&&o<=pc&&body>Math.abs(pc-po))pats.push("bullish-engulfing");
        if(dir<0&&pc>po&&cl<=po&&o>=pc&&body>Math.abs(pc-po))pats.push("bearish-engulfing");
        if(ph>0&&h>0&&Math.abs(h-ph)/o<0.0002&&upWick>0)pats.push("tweezer-top");
        if(pl>0&&l>0&&Math.abs(l-pl)/o<0.0002&&loWick>0)pats.push("tweezer-bottom");
      }
    }
    return {dir,bodyBps:bps(cl-o),rangeBps:bps(range),upWickBps:bps(upWick),
      loWickBps:bps(loWick),bodyRatio:r2(bodyRatio),closePos:r2(closePos),
      upWickRatio:r2(upWick/range),loWickRatio:r2(loWick/range),
      strength,patterns:pats,
      label:pats[0]||(dir>0?(bodyRatio>0.6?"long-green":bodyRatio>0.3?"green":"short-green")
        :dir<0?(bodyRatio>0.6?"long-red":bodyRatio>0.3?"red":"short-red"):"flat")};
  }
  function strengthSeq(candles){
    const list=(candles||[]).filter(Boolean).slice(-15);
    const an=list.map((c,i)=>anatomy(c,list[i-1],i?Math.sign(((Array.isArray(list[i-1])?list[i-1][2]:list[i-1].c)-(Array.isArray(list[0])?list[0][1]:list[0].o))):0)).filter(Boolean);
    if(!an.length)return{seq:[],sum:0,slope:0,phase:"unknown",last:null,patterns:[]};
    const seq=an.map(a=>a.strength);
    const sum=seq.reduce((s,v)=>s+v,0);
    const half=Math.max(1,Math.floor(seq.length/2));
    const early=seq.slice(0,half).reduce((s,v)=>s+Math.abs(v),0)/half;
    const late=seq.slice(-half).reduce((s,v)=>s+Math.abs(v),0)/half;
    const slope=early>0?r2((late-early)/early):0;
    const dirSum=Math.sign(sum);
    let phase="cruising";
    if(Math.abs(sum)<25)phase="neutral/chop";
    else if(slope>=0.35)phase="accelerating";
    else if(slope<=-0.35)phase="exhausting";
    else if(seq.length>=3&&Math.sign(seq[seq.length-1])!==dirSum&&Math.abs(seq[seq.length-1])>30)phase="reversing?";
    return {seq,sum,slope,phase,dir:dirSum,last:an[an.length-1],
      patterns:an.flatMap(a=>a.patterns),
      exhaustion:phase==="exhausting"?clamp(Math.round(-slope*100),0,100):0,
      acceleration:phase==="accelerating"?clamp(Math.round(slope*100),0,100):0};
  }
  function chaos(candles,sigmaBps){
    const list=(candles||[]).filter(Boolean).slice(-15);
    const an=list.map(c=>anatomy(c)).filter(Boolean);
    if(an.length<3)return{score:null,label:"no-data",flips:0,wickShare:null};
    let flips=0;for(let i=1;i<an.length;i++)if(an[i].dir&&an[i-1].dir&&an[i].dir!==an[i-1].dir)flips++;
    const wickShare=an.reduce((s,a)=>s+a.upWickRatio+a.loWickRatio,0)/an.length;
    const rangeAvg=an.reduce((s,a)=>s+a.rangeBps,0)/an.length;
    const volPart=sigmaBps>0?clamp(rangeAvg/(sigmaBps*2.2),0,1):0.4;
    const score=Math.round(clamp(flips/(an.length-1)*45+wickShare*35+volPart*20,0,100));
    return {score,label:score>=65?"chaotic":score>=40?"choppy":"orderly",flips,
      wickShare:r2(wickShare),rangeBps:r2(rangeAvg)};
  }
  function structure(candles){
    const list=(candles||[]).filter(Boolean).slice(-60)
      .map(c=>({h:Array.isArray(c)?+c[3]:+c.h,l:Array.isArray(c)?+c[4]:+c.l,
        c:Array.isArray(c)?+c[2]:+c.c})).filter(x=>x.h>0&&x.l>0);
    if(list.length<7)return{label:"no-data",swings:[],wavelengthMin:null,amplitudeBps:null,ampSlope:null};
    const swings=[];
    for(let i=2;i<list.length-2;i++){
      if(list[i].h>=list[i-1].h&&list[i].h>=list[i-2].h&&list[i].h>=list[i+1].h&&list[i].h>=list[i+2].h)
        swings.push({i,kind:"H",px:list[i].h});
      if(list[i].l<=list[i-1].l&&list[i].l<=list[i-2].l&&list[i].l<=list[i+1].l&&list[i].l<=list[i+2].l)
        swings.push({i,kind:"L",px:list[i].l});
    }
    const hs=swings.filter(s=>s.kind==="H"),ls=swings.filter(s=>s.kind==="L");
    const hh=hs.length>=2?hs[hs.length-1].px>hs[hs.length-2].px:null;
    const hl=ls.length>=2?ls[ls.length-1].px>ls[ls.length-2].px:null;
    let label="range";
    if(hh&&hl)label="uptrend HH/HL";else if(hh===false&&hl===false)label="downtrend LH/LL";
    else if(hh===false&&hl)label="compressing";else if(hh&&hl===false)label="expanding/chaos";
    const amps=[];
    for(let i=1;i<swings.length;i++)amps.push(Math.abs(swings[i].px-swings[i-1].px)/swings[i].px*10000);
    const gaps=[];for(let i=1;i<hs.length;i++)gaps.push(hs[i].i-hs[i-1].i);
    return {label,hh,hl,swings:swings.slice(-8),
      wavelengthMin:gaps.length?r2(gaps.reduce((s,v)=>s+v,0)/gaps.length):null,
      amplitudeBps:amps.length?r2(amps[amps.length-1]):null,
      ampSlope:amps.length>=2&&amps[amps.length-2]>0?r2((amps[amps.length-1]-amps[amps.length-2])/amps[amps.length-2]):null};
  }
  // ---- context tags (deterministic from real fields; never invented) ----
  function sessionOf(ts){const h=new Date(ts*1000).getUTCHours();
    return h>=0&&h<8?"asia":h<13?"europe":h<21?"us":"late-us";}
  function contextTags(o){
    o=o||{};const tags=[];
    if(o.ts)tags.push("session:"+sessionOf(o.ts));
    if(o.regime)tags.push("regime:"+o.regime);
    if(o.phase)tags.push("phase:"+String(o.phase).replace(/[^a-z-]/gi,""));
    if(o.whaleDir)tags.push("whale:"+String(o.whaleDir).toLowerCase());
    if(o.strikeBps!=null&&isFinite(o.strikeBps)){
      const a=Math.abs(o.strikeBps);
      tags.push("strike:"+(o.strikeBps>=0?"above-":"below-")+(a<5?"near":a<15?"mid":"far"));}
    if(o.segIndex!=null)tags.push("seg:"+(o.segIndex<5?"early":o.segIndex<10?"mid":"late"));
    return tags.slice(0,6);
  }
  function regimeOf(path){
    const p=(path||[]).filter(v=>v!=null&&+v>0).map(Number);
    if(p.length<6)return null;
    const move=Math.abs(p[p.length-1]/p[0]-1)*10000;
    const range=(Math.max(...p)-Math.min(...p))/p[0]*10000;
    return range>0&&move/range>=0.55?"trend":"range";
  }
  // session-aware shadow weighting: same-session templates get +weight
  function sessionWeight(liveTs,templateClose){
    if(!liveTs||!templateClose)return 1;
    return sessionOf(liveTs)===sessionOf(templateClose)?1.25:0.9;
  }
  // ---- forming-candle Flip Risk (conditional probability, shadow) ----
  function flipRisk(o){
    o=o||{};const a=o.anatomy;if(!a||!a.dir)return{risk:null,label:"no-data"};
    let risk=18;const why=[];
    const reject=a.dir>0?a.upWickRatio:a.loWickRatio;
    if(reject>=0.35){risk+=26;why.push("rejection wick");}
    else if(reject>=0.2){risk+=13;why.push("wick growing");}
    if(a.bodyRatio<=0.15){risk+=16;why.push("barely winning");}
    if(o.flowDir&&Math.sign(o.flowDir)!==a.dir){risk+=18;why.push("flow against");}
    if(o.phase==="exhausting"){risk+=14;why.push("exhaustion");}
    if(o.chaos!=null&&o.chaos>=65){risk+=10;why.push("chaos");}
    const frac=o.elapsedFrac==null?0.5:clamp(o.elapsedFrac,0,1);
    risk=Math.round(clamp(risk*(1.15-frac*0.5),2,92));
    return {risk,label:risk>=60?"high":risk>=38?"watch":"low",why,
      note:"shadow conditional estimate — graded at candle close, no trade influence"};
  }
  function candlePathSummary(strip){
    const rows=(strip||[]).filter(p=>p&&p.label&&p.label!=="missing");
    if(!rows.length)return{label:"no-data",segments:0};
    const up=rows.filter(p=>/^up/.test(p.label)).length;
    return {segments:rows.length,upSegs:up,downSegs:rows.length-up,
      label:rows.map(p=>p.label.replace("up-","↑").replace("down-","↓")
        .replace("large","L").replace("medium","M").replace("small","S")).join(" "),
      note:"predicted segment path (shadow), graded per segment"};
  }
  // ---- Auto stand-down guards (conservative; paper only) ----
  function confluenceVeto(o){
    o=o||{};const side=o.side;if(!side)return{veto:false};
    const opp=side==="UP"?"DOWN":"UP";let votes=0;const why=[];
    if(o.whaleDir===opp){votes++;why.push("whales "+opp.toLowerCase());}
    if(o.dnaPredUp!=null&&((opp==="UP"&&o.dnaPredUp>=68)||(opp==="DOWN"&&o.dnaPredUp<=32))){
      votes++;why.push("DNA "+o.dnaPredUp+"% UP");}
    if(o.strengthSum!=null&&Math.abs(o.strengthSum)>=120&&
       Math.sign(o.strengthSum)===(opp==="UP"?1:-1)){votes++;why.push("strength "+o.strengthSum);}
    if(o.phase==="accelerating"&&o.strengthDir===(opp==="UP"?1:-1)){votes++;why.push("accelerating "+opp);}
    // v6.2.1: structure / momentum / L2 / flip / chaos join the vote —
    // screenshot failure was repeated UPs into a turn the other systems saw.
    if(o.structure===(opp==="UP"?"uptrend HH/HL":"downtrend LH/LL")){votes++;why.push("structure "+opp);}
    if(o.mom5Bps!=null&&Math.abs(o.mom5Bps)>=8&&
       Math.sign(o.mom5Bps)===(opp==="UP"?1:-1)){votes++;why.push("mom5 "+r2(o.mom5Bps)+"bps "+opp);}
    if(o.l2Imbalance!=null&&Math.abs(o.l2Imbalance)>=0.3&&
       Math.sign(o.l2Imbalance)===(opp==="UP"?1:-1)){votes++;why.push("L2 imbalance "+o.l2Imbalance);}
    if(o.flipRisk!=null&&o.flipRisk>=62){votes++;why.push("flip risk "+o.flipRisk+"%");}
    if(o.chaos!=null&&o.chaos>=72){votes++;why.push("chaos "+o.chaos);}
    const veto=votes>=3;
    return {veto,votes,why,
      reason:veto?"stand-down: fade "+side+" conflicts aligned "+opp+" flow ("+why.join(", ")+")":null};
  }
  function lateWindowGate(o){
    o=o||{};const left=o.leftSec,side=o.side;
    if(left==null||left>=180||!side)return{block:false};
    const cushion=o.cushionBps; // signed vs strike, + = above
    const sigma=o.sigmaBpsPerMin>0?o.sigmaBpsPerMin:6;
    const mins=Math.max(0.2,left/60);
    const reach=sigma*Math.sqrt(mins)*1.6; // plausible move bps
    if(cushion==null)return{block:false};
    const need=side==="UP"?-cushion:cushion; // bps move required to win
    const dead=need>reach&&(o.ask==null||o.ask<=12||(o.pw!=null&&o.pw<=0.18));
    return {block:dead,needBps:r2(need),reachBps:r2(reach),
      reason:dead?"late-window gate: "+side+" needs "+r2(need)+"bps in "+
        Math.round(left)+"s, plausible reach ~"+r2(reach)+"bps — no dead-side hope buy":null};
  }
  function entryConfirm(o){
    o=o||{};const list=(o.candles||[]).filter(Boolean);
    if(list.length<2||!o.side)return{state:"no-data",allow:true};
    const last=anatomy(list[list.length-1],list[list.length-2]);
    const prevH=Array.isArray(list[list.length-2])?+list[list.length-2][3]:+list[list.length-2].h;
    const prevL=Array.isArray(list[list.length-2])?+list[list.length-2][4]:+list[list.length-2].l;
    const px=o.price;
    const pullback=last&&(last.patterns.includes("doji")||last.patterns.includes("spinning-top")||
      Math.abs(last.strength)<=25);
    const breakout=px>0&&((o.side==="UP"&&prevH>0&&px>prevH)||(o.side==="DOWN"&&prevL>0&&px<prevL));
    const chasing=last&&Math.abs(last.strength)>=70&&
      Math.sign(last.strength)===(o.side==="UP"?1:-1)&&!breakout;
    return {state:breakout?"breakout-confirm":pullback?"pullback/doji":chasing?"chasing":"neutral",
      allow:!chasing||!!o.shadowOnly,
      reason:chasing?"entry timing: chasing long-body candle — wait pullback/doji or breakout confirm":null};
  }
  // ---- predictive exit scoring (shadow-graded; influence off default) ----
  function exitScore(o){
    o=o||{};let score=50;const why=[];
    const sideDir=o.side==="UP"?1:-1;
    if(o.phase==="accelerating"&&o.strengthDir===sideDir){score-=22;why.push("acceleration: hold");}
    if(o.phase==="exhausting"&&o.strengthDir===sideDir){score+=20;why.push("exhaustion");}
    if(o.flipRisk!=null&&o.flipRisk>=60){score+=18;why.push("flip risk "+o.flipRisk+"%");}
    else if(o.flipRisk!=null&&o.flipRisk<=25){score-=8;why.push("flip risk low");}
    if(o.whaleDir&&o.whaleDir!==o.side){score+=14;why.push("whales against");}
    if(o.chaos!=null&&o.chaos>=70){score+=8;why.push("chaos");}
    if(o.net!=null&&o.peakNet>0&&o.net<o.peakNet*0.45){score+=12;why.push("giveback >55% of peak");}
    // v6.2.1 sim lesson: early exits pay spread+fees twice (sim round
    // trip 3.9-5.5c) — penalize out-now early unless flip risk is high.
    if(o.leftSec!=null&&o.leftSec>480&&(o.flipRisk==null||o.flipRisk<62)){
      score-=12;why.push("early-exit fee penalty: hold");}
    if(o.leftSec!=null&&o.leftSec<=75&&o.cushionBps!=null&&
       Math.sign(o.cushionBps)===sideDir&&Math.abs(o.cushionBps)>=12){
      score-=16;why.push("settlement cushion locked-ish");}
    score=Math.round(clamp(score,0,100));
    return {score,action:score>=68?"out-now":score>=45?"watch/later":"hold",why,
      note:"shadow-graded vs hold outcome; no influence unless toggle on"};
  }
  // ---- graph LOD + tick tiering ----
  function lodPlan(spanSec,widthPx){
    const span=Math.max(60,spanSec||900),w=Math.max(200,widthPx||800);
    const target=Math.min(240,Math.max(60,Math.round(w/4)));
    const bucketSec=span<=1200?0:span<=5400?60:span<=21600?300:span<=86400?900:3600;
    return {bucketSec,maxBuckets:target,
      label:bucketSec===0?"tick detail":bucketSec<900?(bucketSec/60)+"-min candles":
        bucketSec<3600?"15-min candles":"hourly candles"};
  }
  function aggregate(candles,t0,t1,maxBuckets){
    const vis=(candles||[]).filter(c=>c&&c[0]+60>=t0&&c[0]<=t1)
      .slice().sort((a,b)=>a[0]-b[0]);
    if(!vis.length)return[];
    // v6.2 coalesce: buckets aligned to absolute time grid, so panning
    // never shifts a dip into the wrong window/minute.
    const bw=Math.max(1,Math.ceil(vis.length/(maxBuckets||240)));
    const bwSec=bw*60,out=[];let cur=null;
    for(const c of vis){
      const start=Math.floor(c[0]/bwSec)*bwSec;
      if(!cur||cur[0]!==start){cur=[start,c[1],c[2],c[3],c[4],bwSec];out.push(cur);}
      else{cur[2]=c[2];cur[3]=Math.max(cur[3],c[3]);cur[4]=Math.min(cur[4],c[4]);}
    }
    return out;
  }
  // Old-window tick tiering: keep 1s aggregates + path; never delete
  // settlement-relevant final-60s ticks. Pure planner (data-safe).
  function tickTierPlan(ticks,closeTs,nowTs){
    const list=ticks||[];const age=nowTs-closeTs;
    if(age<86400)return{action:"keep-raw",keep:list.length};
    const seen=new Map();let keptFinal=0;
    for(const t of list){const ts=Array.isArray(t)?t[0]:t.t;
      if(ts>=closeTs-60){keptFinal++;continue;}
      seen.set(Math.floor(ts),t);}
    return {action:"tier-1s+final60-raw",keep:seen.size+keptFinal,
      from:list.length,saved:Math.max(0,list.length-seen.size-keptFinal)};
  }
  // Snapshot-at-close (v6.1.1, additive): compact index written with
  // the saved window so DNA/context scans need not re-derive it.
  // Raw ticks are KEPT — retention unchanged, no pruning by default.
  function windowSnapshot(o){
    o=o||{};const candles=o.candles||[],path=o.path||[];
    const an=candles.map((c,i)=>anatomy(c,candles[i-1],0)).filter(Boolean);
    const snap={v:1,close:o.close||null,strike:o.strike||null,end:o.end||null,
      quoteUp:o.quoteUp==null?null:o.quoteUp,settleAvg:o.settleAvg||null,
      segs:an.map(a=>({d:a.dir,s:a.strength,p:a.pattern})),
      pathPts:path.filter(v=>v!=null).length,
      chaos:chaos(candles).score,phase:strengthSeq(candles).phase,
      ticksKept:true,retention:"unchanged"};
    snap.bytes=JSON.stringify(snap).length;return snap;
  }

  // ---- v6.2 next-strike prediction (shadow, graded vs flat baseline) ----
  // Next strike = settlement average around next open, so it DRIFTS with
  // trend; copying current strike flat (old behavior) ignores momentum.
  // Inputs are actuals only; missing inputs contribute 0, never invented.
  function nextStrike(o){
    o=o||{};const price=+o.price,strike=+o.strike;
    if(!(price>0)||!(strike>0))return null;
    const leftMin=clamp((o.leftSec==null?450:o.leftSec)/60,0,15);
    const sigmaBpsMin=o.sigmaBpsPerMin>0?o.sigmaBpsPerMin:6;
    const why=[];let driftBps=0;
    // Anchor: where price sits vs strike now carries into next average.
    const cushionBps=(price/strike-1)*10000;
    const carry=clamp(leftMin/15,0.15,1); // late window: average mostly set
    // v6.2.1 sim lesson: anchor to cushion/price-now (MAE $57 vs flat
    // $130 in sim), damp momentum hard (extrapolation hurt MAE).
    driftBps+=cushionBps*(0.75+0.25*(1-carry));
    if(Math.abs(cushionBps)>=3)why.push("cushion "+r2(cushionBps)+"bps");
    // Settlement-average drift: trailing avg vs strike (actual ticks).
    if(o.settleAvg>0){const sd=(o.settleAvg/strike-1)*10000;
      driftBps+=sd*0.45;if(Math.abs(sd)>=3)why.push("settle-avg drift "+r2(sd)+"bps");}
    // Momentum persistence, decayed by phase.
    const mom5=o.mom5Bps==null?0:+o.mom5Bps, mom15=o.mom15Bps==null?0:+o.mom15Bps;
    let phaseMult=1;
    if(o.phase==="accelerating")phaseMult=1.25;
    else if(o.phase==="exhausting")phaseMult=0.35;
    else if(o.phase==="reversing?")phaseMult=-0.3;
    else if(o.phase==="neutral/chop")phaseMult=0.45;
    const momDrift=(mom5*0.22+mom15*0.08)*Math.sqrt(Math.max(leftMin,0.5)/5)*phaseMult;
    driftBps+=clamp(momDrift,-18,18); // v6.2.1 damped (was 0.55/0.2, ±40)
    if(Math.abs(mom5)>=4)why.push("mom5 "+r2(mom5)+"bps x"+phaseMult+" ("+(o.phase||"phase?")+")");
    if(o.strengthSum!=null&&Math.abs(o.strengthSum)>=60){
      driftBps+=clamp(o.strengthSum/40,-6,6);why.push("strength Σ"+o.strengthSum);}
    if(o.structure==="uptrend HH/HL"){driftBps+=2.5;why.push("HH/HL");}
    else if(o.structure==="downtrend LH/LL"){driftBps-=2.5;why.push("LH/LL");}
    if(o.dnaPredUp!=null){const t=clamp((o.dnaPredUp-50)/12,-3,3);
      driftBps+=t;if(Math.abs(t)>=1)why.push("DNA "+Math.round(o.dnaPredUp)+"% UP");}
    if(o.dynEnd>0){const d=(o.dynEnd/strike-1)*10000;driftBps+=clamp(d*0.18,-8,8);
      if(Math.abs(d)>=5)why.push("dynamic end "+r2(d)+"bps");}
    if(o.localEnd>0){const d=(o.localEnd/strike-1)*10000;driftBps+=clamp(d*0.12,-6,6);}
    if(o.l2Imbalance!=null&&Math.abs(o.l2Imbalance)>=0.25){
      driftBps+=clamp(o.l2Imbalance*3,-3,3);why.push("L2 imbalance "+o.l2Imbalance);}
    const chaosW=o.chaos!=null&&o.chaos>=65?1.35:1;
    const halfBps=Math.max(3,sigmaBpsMin*Math.sqrt(Math.max(leftMin,1))*1.28*chaosW);
    const pred=strike*(1+driftBps/10000);
    const z=driftBps/Math.max(halfBps/1.28,1);
    const probUp=Math.round(clamp(50+30*Math.tanh(z*0.7),6,94));
    return {dir:Math.abs(driftBps)<1.5?"FLAT":driftBps>0?"UP":"DOWN",
      probUp,predStrike:r2(pred),flatStrike:r2(strike),
      lo:r2(strike*(1+(driftBps-halfBps)/10000)),
      hi:r2(strike*(1+(driftBps+halfBps)/10000)),
      driftBps:r2(driftBps),halfBps:r2(halfBps),why,
      note:"shadow: graded vs actual next strike + flat baseline; no trade influence"};
  }
  function gradeNextStrike(pred,actualStrike){
    if(!pred||!(actualStrike>0)||!(pred.flatStrike>0))return null;
    const moveBps=(actualStrike/pred.flatStrike-1)*10000;
    const errBps=Math.abs(actualStrike-pred.predStrike)/pred.flatStrike*10000;
    const flatErrBps=Math.abs(moveBps);
    const dirHit=Math.abs(moveBps)<1?null:
      (pred.dir==="FLAT"?false:(moveBps>0)===(pred.dir==="UP"));
    return {actualStrike:r2(actualStrike),moveBps:r2(moveBps),
      errBps:r2(errBps),flatErrBps:r2(flatErrBps),
      beatFlat:errBps<flatErrBps,dirHit,
      inRange:actualStrike>=pred.lo&&actualStrike<=pred.hi};
  }
  function nextStrikeStats(rows){
    const g=(rows||[]).filter(r=>r&&r.grade);
    if(!g.length)return{n:0,dirHitPct:null,beatFlatPct:null,maeBps:null,flatMaeBps:null,inRangePct:null};
    const dh=g.filter(r=>r.grade.dirHit!=null);
    const avg=f=>r2(g.reduce((s,r)=>s+f(r),0)/g.length);
    return {n:g.length,
      dirHitPct:dh.length?Math.round(100*dh.filter(r=>r.grade.dirHit).length/dh.length):null,
      beatFlatPct:Math.round(100*g.filter(r=>r.grade.beatFlat).length/g.length),
      maeBps:avg(r=>r.grade.errBps),flatMaeBps:avg(r=>r.grade.flatErrBps),
      inRangePct:Math.round(100*g.filter(r=>r.grade.inRange).length/g.length)};
  }
  // ---- v6.2 sampled Level 2 (actual public book, top-20, raw discarded) ----
  function level2Summary(book,prev,nowSec){
    if(!book||!Array.isArray(book.bids)||!Array.isArray(book.asks)||
       !book.bids.length||!book.asks.length)return null;
    const norm=(levels,side)=>(levels||[]).slice(0,20).map(lv=>{
      const px=+lv[0],sz=+lv[1];
      return px>0&&sz>0?{side,px:r2(px),sz,usd:Math.round(px*sz)}:null;
    }).filter(Boolean);
    const bids=norm(book.bids,"bid"),asks=norm(book.asks,"ask");
    if(!bids.length||!asks.length)return null;
    const mid=(bids[0].px+asks[0].px)/2;
    const sum=a=>a.reduce((s,x)=>s+x.usd,0);
    const bidUsd=sum(bids),askUsd=sum(asks);
    const walls=[...bids,...asks].filter(w=>Math.abs(w.px/mid-1)*10000<=25)
      .sort((a,b)=>b.usd-a.usd).slice(0,3)
      .map(w=>({side:w.side,px:w.px,usd:w.usd,
        distBps:r2(Math.abs(w.px/mid-1)*10000)}));
    // Disappearing walls: previous top wall gone or shrunk >60% nearby.
    const vanished=[];
    if(prev&&Array.isArray(prev.walls))for(const pw of prev.walls){
      const cur=[...bids,...asks].filter(w=>w.side===pw.side&&
        Math.abs(w.px-pw.px)/pw.px*10000<=3).sort((a,b)=>b.usd-a.usd)[0];
      if(pw.usd>=250000&&(!cur||cur.usd<pw.usd*0.4))
        vanished.push({side:pw.side,px:pw.px,wasUsd:pw.usd,
          nowUsd:cur?cur.usd:0});
    }
    return {at:nowSec||null,mid:r2(mid),bestBid:bids[0].px,bestAsk:asks[0].px,
      spreadBps:r2((asks[0].px-bids[0].px)/mid*10000),
      levels:{bids:bids.length,asks:asks.length},bidUsd,askUsd,
      imbalance:bidUsd+askUsd>0?r2((bidUsd-askUsd)/(bidUsd+askUsd)):null,
      walls,vanished,
      note:"Coinbase public book top-20 sampled; raw levels discarded; shadow"};
  }
  // Grade an L2 imbalance call vs actual price move over horizon.
  function gradeLevel2(snap,priceLater){
    if(!snap||snap.imbalance==null||!(snap.mid>0)||!(priceLater>0))return null;
    const moveBps=(priceLater/snap.mid-1)*10000;
    const call=Math.abs(snap.imbalance)<0.15?"FLAT":snap.imbalance>0?"UP":"DOWN";
    return {call,moveBps:r2(moveBps),
      hit:Math.abs(moveBps)<1||call==="FLAT"?null:(moveBps>0)===(call==="UP")};
  }

  // ---- v6.2.1 simulator-lesson guards (synthetic-sim stays OFFLINE;
  // these are rules graded on REAL windows, never trained on sim) ----
  // Kalshi taker fee per contract in cents, ceil-rounded per order:
  // small orders pay a rounding tax (sim: 1 @26c = 2.00c vs 1.35c @100).
  function feePerContractC(n,askC){
    n=Math.max(1,Math.round(n||1));const p=clamp((askC||50)/100,0.01,0.99);
    return r2(Math.ceil(0.07*n*p*(1-p)*100-1e-9)/n); // total fee cents / contracts
  }
  function simGuard(o){
    o=o||{};const side=o.side;if(!side)return{block:false,votes:0,why:[]};
    const why=[];let votes=0;
    const feeC=feePerContractC(o.contracts,o.ask);
    const minEdgeC=r2(feeC+0.8); // fee + spread/slip allowance
    if(o.edgeC!=null&&o.edgeC<minEdgeC){votes++;
      why.push("edge "+r2(o.edgeC)+"c < fee-aware min "+minEdgeC+"c (fee "+feeC+"c/contract @"+(o.contracts||1)+")");}
    if(o.chaos!=null&&o.chaos>=65){votes++;why.push("chaos "+o.chaos+" stand-down");}
    else if(o.regime==="range"&&o.chaos!=null&&o.chaos>=50&&
      o.cushionBps!=null&&Math.abs(o.cushionBps)<5){votes++;
      why.push("range/chop near strike (sim favorite trap)");}
    // Dead-side late: cheap is priced, not free (sim comeback 1.48% @<=5c,3m).
    let dead=false;
    if(o.leftSec!=null&&o.leftSec<=180&&o.ask!=null&&o.ask<=12&&o.cushionBps!=null){
      const sigma=o.sigmaBpsPerMin>0?o.sigmaBpsPerMin:6;
      const reach=sigma*Math.sqrt(Math.max(0.2,o.leftSec/60))*1.6;
      const need=side==="UP"?-o.cushionBps:o.cushionBps;
      dead=need>reach||o.ask<=5;
      if(dead){votes+=2;why.push("dead-side late: "+side+" "+o.ask+"c needs "+
        r2(Math.max(need,0))+"bps, reach ~"+r2(reach)+"bps");}
    }
    // Entry wait: early thin-edge entries bleed most (sim m5 -3.10c vs
    // m12 -1.97c favorite EV) — wait unless edge is fat.
    if(o.leftSec!=null&&o.leftSec>600&&o.edgeC!=null&&o.edgeC<minEdgeC+2){
      votes++;why.push("early thin edge — wait (sim: waiting bleeds less)");}
    const block=votes>=2;
    return {block,votes,why,feeC,minEdgeC,dead,
      reason:block?"sim-guard stand-down: "+why.join("; "):null,
      note:"simulator-lesson guard, graded on real windows; synthetic data never trains/gates"};
  }
  // Anti-averaging + per-window direction-flip guard. Screenshot
  // 2026-12-26 01:46: Auto stacked UPs at the top into a crash.
  function averagingGuard(o){
    o=o||{};const side=o.side;if(!side)return{block:false,why:[]};
    const entries=o.entries||[];
    const same=entries.filter(e=>e&&e.side===side);
    const opp=entries.filter(e=>e&&e.side&&e.side!==side);
    const why=[];let block=false;
    if(opp.length>=1&&same.length===0){
      // Direction flip inside one window: hedging/flipping blindly pays
      // fees both ways; require a fat edge to flip.
      if(o.edgeC==null||o.edgeC<8){block=true;
        why.push("direction-flip guard: already "+opp.length+" "+opp[0].side+
          " this window, flip to "+side+" needs >=8c edge (now "+
          (o.edgeC==null?"?":r2(o.edgeC)+"c")+")");}
    }
    // v6.2.2 cluster spacing: repeat same-side <45s after last entry
    // needs fat edge — triangles must not stack at the top.
    const lastSame=same[same.length-1];
    if(lastSame&&o.now!=null&&lastSame.t!=null&&o.now-lastSame.t<45&&
       (o.edgeC==null||o.edgeC<8)){block=true;
      why.push("cluster guard: last "+side+" "+Math.round(o.now-lastSame.t)+
        "s ago, repeat needs >=8c edge or 45s spacing");}
    if(same.length>=1){
      const first=same[0];
      const askDrop=(first.ask!=null&&o.ask!=null)?first.ask-o.ask:null;
      const cushMove=(first.cushionBps!=null&&o.cushionBps!=null)
        ?(side==="UP"?first.cushionBps-o.cushionBps:o.cushionBps-first.cushionBps):null;
      const adverse=same.length>=2
        ? (askDrop!=null&&askDrop>=8)||(cushMove!=null&&cushMove>=6)
        : (askDrop!=null&&askDrop>=6)||(cushMove!=null&&cushMove>=5);
      const confirm=o.structure===(side==="UP"?"uptrend HH/HL":"downtrend LH/LL")||
        (o.phase==="accelerating"&&o.strengthDir===(side==="UP"?1:-1))||
        o.whaleDir===side;
      if(adverse&&(!confirm||(askDrop!=null&&askDrop>=15))){block=true;
        why.push("no averaging down: "+same.length+" "+side+" already, ask "+
          (askDrop!=null?"down "+r2(askDrop)+"c":"")+
          (cushMove!=null?" cushion against "+r2(cushMove)+"bps":"")+
          (confirm?" (confirm overridden: deep adverse)":" no fresh confirm"));}
    }
    if(same.length>=1&&(o.phase==="reversing?"||o.phase==="exhausting")&&
       o.strengthSum!=null&&Math.abs(o.strengthSum)>=80&&
       Math.sign(o.strengthSum)!==(side==="UP"?1:-1)){
      block=true;why.push("phase "+o.phase+" + strength "+o.strengthSum+
        " against repeat "+side);}
    return {block,why,sameCount:same.length,oppCount:opp.length,
      reason:block?"avg/flip guard: "+why.join("; "):null};
  }
  // Grade a blocked entry vs the real window outcome (after fees).
  function gradeGuard(row,outcomeUp){
    if(!row||!row.side||row.ask==null||outcomeUp==null)return null;
    const won=(row.side==="UP")===(!!outcomeUp);
    const pnlC=r2((won?100-row.ask:-row.ask)-feePerContractC(1,row.ask));
    return {won,pnlC,savedC:r2(-pnlC)};
  }
  function guardStats(rows){
    const g=(rows||[]).filter(r=>r&&r.grade);
    if(!g.length)return{n:0,savedC:null,avgSavedC:null,blockedWinPct:null};
    const saved=g.reduce((s,r)=>s+r.grade.savedC,0);
    return {n:g.length,savedC:r2(saved),avgSavedC:r2(saved/g.length),
      blockedWinPct:Math.round(100*g.filter(r=>r.grade.won).length/g.length)};
  }
  const MODULE_LABELS=[
    ["Candle DNA","record+grade","shadow"],["DNA Builder","grade","shadow"],
    ["Market Knowledge","record+grade","shadow"],["Flip Risk","grade","shadow"],
    ["Local Model","grade","shadow"],["Dynamic forecast","grade","shadow"],
    ["Window Oracle","grade","display"],["Whale Watch","record+grade","veto-input"],
    ["Auto Trader","influence","paper caps"],["Exit Manager","influence","paper"],
    ["Pattern Recognizer","grade","weak/shadow"],["Graph Events","grade","shadow"],
    ["Settlement Timing","grade","shadow"],["Market Context","record","shadow"],
    ["Level 2 depth","record+grade","shadow sampled"],
    ["Next-Strike","grade","shadow"],["Sim guards","grade","shadow (sim lessons, real grading)"],
    ["Avg/flip guard","influence","paper stand-down"],["Beginner Guide","removed","cut v6.1"],
    ["Media plugins","removed","cut v6.0"]];
  const api={anatomy,strengthSeq,chaos,structure,contextTags,sessionOf,
    regimeOf,sessionWeight,flipRisk,candlePathSummary,confluenceVeto,
    lateWindowGate,entryConfirm,exitScore,lodPlan,aggregate,tickTierPlan,windowSnapshot,
    nextStrike,gradeNextStrike,nextStrikeStats,level2Summary,gradeLevel2,
    feePerContractC,simGuard,averagingGuard,gradeGuard,guardStats,
    MODULE_LABELS,version:"6.3.0"};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  root.LP_KNOW=api;
  // ---- browser UI (cheap tiles, 2s cadence, collapsed summary) ----
  if(typeof document!=="undefined"){
    const CFG_KEY="lp_know_cfg_v61",LOG_KEY="lp_know_shadow_v61";
    const cfg=()=>{try{return Object.assign({veto:true,late:true,
      entryConfirm:false,exitInfluence:false,simGuards:false,avgGuard:true},
      JSON.parse(localStorage.getItem(CFG_KEY)||"{}"));}catch(e){
      return{veto:true,late:true,entryConfirm:false,exitInfluence:false,simGuards:false,avgGuard:true};}};
    api.cfg=cfg;
    api.setCfg=(k,v)=>{const c=cfg();c[k]=!!v;
      try{localStorage.setItem(CFG_KEY,JSON.stringify(c));}catch(e){}};
    api.shadowLog=(row)=>{try{const a=JSON.parse(localStorage.getItem(LOG_KEY)||"[]");
      a.push(Object.assign({at:Math.floor(Date.now()/1000)},row));
      localStorage.setItem(LOG_KEY,JSON.stringify(a.slice(-400)));}catch(e){}};
    api.shadowStats=()=>{try{const a=JSON.parse(localStorage.getItem(LOG_KEY)||"[]");
      const by={};a.forEach(r=>{by[r.kind]=(by[r.kind]||0)+1;});
      return{n:a.length,by};}catch(e){return{n:0,by:{}};}};
    let lastRender=0;
    const esc=s=>String(s==null?"":s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
    function render(){
      const now=Date.now();if(now-lastRender<1800)return;lastRender=now;
      const body=document.getElementById("knowBody");if(!body)return;
      const st=root.__lpKnowState?root.__lpKnowState():null;
      const chip=document.getElementById("knowChip");
      const sub=document.getElementById("knowSub");
      if(!st||!st.candles||st.candles.length<3){
        body.innerHTML='<div class="empty">Waiting for candles — anatomy, phase, chaos, structure and Flip Risk grade in shadow.</div>';
        if(chip)chip.textContent="shadow";return;}
      // v6.3 one candle pass feeds anatomy/phase/chaos/structure/Flip.
      const pass=root.LP_CORE?root.LP_CORE.candlePass(st.candles,
        {forming:st.forming,sigmaBps:st.sigmaBps,flowDir:st.flowDir,
         elapsedFrac:st.elapsedFrac,knowledge:api}):null;
      const seq=pass&&pass.ok?pass.seq:strengthSeq(st.candles);
      const ch=pass&&pass.ok?pass.chaos:chaos(st.candles,st.sigmaBps);
      const stru=pass&&pass.ok?pass.structure:structure(st.candles);
      const forming=pass&&pass.ok?pass.forming:(st.forming?anatomy(st.forming,st.candles[st.candles.length-1],seq.dir):seq.last);
      const fr=pass&&pass.ok?pass.flipRisk:flipRisk({anatomy:forming,flowDir:st.flowDir,phase:seq.phase,
        chaos:ch.score,elapsedFrac:st.elapsedFrac});
      const path=candlePathSummary(st.buildStrip);
      const stats=api.shadowStats(),c=cfg();
      const tile=(k,v)=>'<div class="tile"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>';
      body.innerHTML='<div class="tiles">'+
        tile("Forming candle",forming?forming.label+" · str "+forming.strength:"—")+
        tile("Flip Risk (shadow)",fr.risk==null?"no-data":fr.risk+"% "+fr.label)+
        tile("Phase",seq.phase+" · Σ"+seq.sum)+
        tile("Chaos",ch.score==null?"no-data":ch.score+" "+ch.label)+
        tile("Structure",stru.label)+
        tile("Wavelength",stru.wavelengthMin==null?"—":stru.wavelengthMin+"m · amp "+
          (stru.amplitudeBps==null?"—":stru.amplitudeBps+"bps"))+
        tile("Context tags",(st.contextTags||[]).join(" ")||"—")+
        tile("DNA path (shadow)",path.label)+
        tile("Next strike (shadow)",st.nextStrike?st.nextStrike.dir+" "+st.nextStrike.probUp+"% · $"+Math.round(st.nextStrike.predStrike).toLocaleString():"no-data")+tile("Level 2 depth (shadow)",st.l2?("imb "+st.l2.imbalance+" · "+st.l2.levels.bids+"/"+st.l2.levels.asks+" lv"+(st.l2.vanished&&st.l2.vanished.length?" · wall vanished":"")):"no-data — book unavailable")+
        tile("Shadow log",stats.n+" rows")+
        tile("Symbiosis feeds","DNA ctx · veto · exit · Oracle(shadow)")+
        tile("Veto state",st.vetoState||"armed")+
        tile("Sim guards",st.simGuardState||"shadow grading (real windows)")+
        tile("Avg/flip guard",st.avgState||"armed (no averaging down)")+
        tile("Exit score (shadow)",st.exitState||"no open auto bet")+'</div>'+
        '<div class="tiny" style="margin-top:6px">Shadow-graded · no trade influence. '+
        'Stand-down guards: veto '+(c.veto?"ON":"off")+' · late gate '+(c.late?"ON":"off")+
        ' · entry-confirm '+(c.entryConfirm?"ON":"shadow")+
        ' · exit influence '+(c.exitInfluence?"ON":"shadow")+
        ' · sim guards '+(c.simGuards?"ON (blocking)":"shadow grading")+
        ' · avg/flip guard '+(c.avgGuard?"ON":"off")+'</div>'+
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">'+
        [["veto","Whale/DNA veto"],["late","Late gate"],
         ["entryConfirm","Entry confirm"],["exitInfluence","Exit influence"],
         ["simGuards","Sim guards block"],["avgGuard","Avg/flip guard"]]
         .map(([k,label])=>'<button class="chip" data-know-cfg="'+k+'">'+
           label+": "+(c[k]?"ON":"off")+"</button>").join("")+"</div>";
      body.querySelectorAll("[data-know-cfg]").forEach(b=>b.onclick=()=>{
        api.setCfg(b.dataset.knowCfg,!cfg()[b.dataset.knowCfg]);lastRender=0;render();});
      if(chip)chip.textContent=seq.phase+" · flip "+(fr.risk==null?"—":fr.risk+"%");
      if(sub)sub.textContent="Anatomy · phase · chaos · structure · Flip Risk — shadow";
      root.__lpKnowLive={seq,chaos:ch,structure:stru,flipRisk:fr,forming,at:now,pass:pass?{ok:pass.ok,candles:pass.candles,passes:pass.passes}:null};
    }
    api.render=render;
    // v6.3: no private interval — unified scheduler owns cadence.
    if(root.LP_CORE)root.LP_CORE.scheduler.register("knowledge",2000,render,{priority:3});
    else setInterval(render,2000);
    if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",render);
    else render();
  }
})(typeof window!=="undefined"?window:globalThis);
