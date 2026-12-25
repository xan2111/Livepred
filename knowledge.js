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
    const vis=(candles||[]).filter(c=>c&&c[0]+60>=t0&&c[0]<=t1);
    if(!vis.length)return[];
    const bw=Math.max(1,Math.ceil(vis.length/(maxBuckets||240))),out=[];
    for(let i=0;i<vis.length;i+=bw){const ch=vis.slice(i,i+bw);
      out.push([ch[0][0],ch[0][1],ch[ch.length-1][2],
        Math.max(...ch.map(c=>c[3])),Math.min(...ch.map(c=>c[4])),bw*60]);}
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
  const MODULE_LABELS=[
    ["Candle DNA","record+grade","shadow"],["DNA Builder","grade","shadow"],
    ["Market Knowledge","record+grade","shadow"],["Flip Risk","grade","shadow"],
    ["Local Model","grade","shadow"],["Dynamic forecast","grade","shadow"],
    ["Window Oracle","grade","display"],["Whale Watch","record+grade","veto-input"],
    ["Auto Trader","influence","paper caps"],["Exit Manager","influence","paper"],
    ["Pattern Recognizer","grade","weak/shadow"],["Graph Events","grade","shadow"],
    ["Settlement Timing","grade","shadow"],["Market Context","record","shadow"],
    ["Level 2 depth","no-data","stub"],["Beginner Guide","removed","cut v6.1"],
    ["Media plugins","removed","cut v6.0"]];
  const api={anatomy,strengthSeq,chaos,structure,contextTags,sessionOf,
    regimeOf,sessionWeight,flipRisk,candlePathSummary,confluenceVeto,
    lateWindowGate,entryConfirm,exitScore,lodPlan,aggregate,tickTierPlan,windowSnapshot,
    MODULE_LABELS,version:"6.1.1"};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  root.LP_KNOW=api;
  // ---- browser UI (cheap tiles, 2s cadence, collapsed summary) ----
  if(typeof document!=="undefined"){
    const CFG_KEY="lp_know_cfg_v61",LOG_KEY="lp_know_shadow_v61";
    const cfg=()=>{try{return Object.assign({veto:true,late:true,
      entryConfirm:false,exitInfluence:false},
      JSON.parse(localStorage.getItem(CFG_KEY)||"{}"));}catch(e){
      return{veto:true,late:true,entryConfirm:false,exitInfluence:false};}};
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
      const seq=strengthSeq(st.candles),ch=chaos(st.candles,st.sigmaBps),
        stru=structure(st.candles);
      const forming=st.forming?anatomy(st.forming,st.candles[st.candles.length-1],seq.dir):seq.last;
      const fr=flipRisk({anatomy:forming,flowDir:st.flowDir,phase:seq.phase,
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
        tile("Level 2 depth","no-data (stub)")+
        tile("Shadow log",stats.n+" rows")+
        tile("Symbiosis feeds","DNA ctx · veto · exit · Oracle(shadow)")+
        tile("Veto state",st.vetoState||"armed")+
        tile("Exit score (shadow)",st.exitState||"no open auto bet")+'</div>'+
        '<div class="tiny" style="margin-top:6px">Shadow-graded · no trade influence. '+
        'Stand-down guards: veto '+(c.veto?"ON":"off")+' · late gate '+(c.late?"ON":"off")+
        ' · entry-confirm '+(c.entryConfirm?"ON":"shadow")+
        ' · exit influence '+(c.exitInfluence?"ON":"shadow")+'</div>'+
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">'+
        [["veto","Whale/DNA veto"],["late","Late gate"],
         ["entryConfirm","Entry confirm"],["exitInfluence","Exit influence"]]
         .map(([k,label])=>'<button class="chip" data-know-cfg="'+k+'">'+
           label+": "+(c[k]?"ON":"off")+"</button>").join("")+"</div>";
      body.querySelectorAll("[data-know-cfg]").forEach(b=>b.onclick=()=>{
        api.setCfg(b.dataset.knowCfg,!cfg()[b.dataset.knowCfg]);lastRender=0;render();});
      if(chip)chip.textContent=seq.phase+" · flip "+(fr.risk==null?"—":fr.risk+"%");
      if(sub)sub.textContent="Anatomy · phase · chaos · structure · Flip Risk — shadow";
      root.__lpKnowLive={seq,chaos:ch,structure:stru,flipRisk:fr,forming,at:now};
    }
    api.render=render;
    setInterval(render,2000);
    if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",render);
    else render();
  }
})(typeof window!=="undefined"?window:globalThis);
