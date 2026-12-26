// v6.2.2 video-bug tests: axis auto-fit/occupancy/history return,
// DNA clone label, Settings/tile CSS, Auto cluster guard.
const fs=require("fs"),path=require("path"),root=path.join(__dirname,"..");
let pass=0,fail=0;const ok=(n,c,d="")=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n+(d?" — "+d:""));};
const app=fs.readFileSync(path.join(root,"app.js"),"utf8");
const html=fs.readFileSync(path.join(root,"index.html"),"utf8");
const qolCss=fs.readFileSync(path.join(root,"qol.css"),"utf8");
const qolJs=fs.readFileSync(path.join(root,"qol.js"),"utf8");
const nat=fs.readFileSync(path.join(root,"native-bridge.js"),"utf8");
const sw=fs.readFileSync(path.join(root,"sw.js"),"utf8");
const K=require(path.join(root,"knowledge.js"));
ok("version 6.2.2/57/v102/cache b",app.includes('android: "6.2.2", versionCode: 57')&&
  app.includes('web: "v102", cache: "20261226b"')&&html.includes("app.js?v=20261226b")&&
  !html.includes("20261226a")&&nat.includes('var VERSION = "6.2.2";')&&
  sw.includes("livepred-shell-v102")&&app.includes('LP_BUILD.android==="6.2.2"')&&K.version==="6.2.2");
const pure=app.slice(app.indexOf("/* lp-chart-pure:start"),app.indexOf("/* lp-chart-pure:end"));
const ctx={};new Function("ctx",pure+";ctx.f={lpAxisAutoFit,lpAxisOccupancy,lpHistoryAutoReturn,lpDnaCloneLabel,lpYAxisWindow,lpCapAxisSpan};")(ctx);
const f=ctx.f;
// video: axis 49045-49449, visible 49065-49180 target narrow -> snap
let r=f.lpAxisAutoFit(49045,49449,49050,49200,{history:true,snap:true});
ok("axis history snap kills huge empty top",r[0]===49050&&r[1]===49200,JSON.stringify(r));
r=f.lpAxisAutoFit(49045,49449,49050,49200,{});
ok("axis narrow target snaps even live",r[1]-r[0]===150,JSON.stringify(r));
r=f.lpAxisAutoFit(49000,49200,48900,49300,{});
ok("axis expand instant never clips",r[0]===48900&&r[1]===49300);
r=f.lpAxisOccupancy(49045,49449,49065,49180,1);
ok("occupancy visible >=45% plot",(49180-49065)/(r[1]-r[0])>=0.45,JSON.stringify(r));
r=f.lpAxisOccupancy(49045,49449,49065,49180,0.5);
ok("occupancy respects user zoom-out yz<1",r[0]===49045&&r[1]===49449);
ok("history auto-return idle 3m",f.lpHistoryAutoReturn(180,1000,1181)===true&&
  f.lpHistoryAutoReturn(180,1000,1100)===false&&f.lpHistoryAutoReturn(0,1000,2000)===false);
ok("DNA label match vs clones clear",
  f.lpDnaCloneLabel(87,25)==="87% match \u00b7 clones UP 25% / DOWN 75%",
  f.lpDnaCloneLabel(87,25));
ok("DNA label partial states",/match/.test(f.lpDnaCloneLabel(87,null))&&
  /DOWN 75%/.test(f.lpDnaCloneLabel(null,25)));
let yw=f.lpYAxisWindow(49000,49200,49100,99999,false);
ok("yPan clamp <=0.6% price",yw[2]<=49100*0.006+1,"yPan="+Math.round(yw[2]));
ok("history anchors/forecast axis gated",app.includes("pannedBack ? [] : [S.strike, S.price, S.disp]")&&
  app.includes("OVERLAY && !pannedBack")&&app.includes("axisAnchor"));
ok("Now live button + reset clears static",html.includes("Now \u00b7 live")&&
  app.includes("LP_CHART_STATIC.key = null; syncCzNow(); dirty = true;"));
ok("Settings full-width tablet grid",qolCss.includes("#view-settings{max-width:min(1400px,100%)")&&
  qolCss.includes("minmax(min(420px,100%),1fr)"));
ok("tile wrap no truncation CSS",/\.tile b,\.tile small,\.fc-val/.test(qolCss)&&
  qolCss.includes("white-space:normal!important"));
ok("keyboard-aware search",qolJs.includes("visualViewport")&&qolCss.includes("body.lp-keyboard"));
ok("self-check new checks",app.includes('"chart-axis-fit"')&&app.includes('"settings-layout"')&&app.includes('"tile-wrap"'));
// Auto cluster guard
let g=K.averagingGuard({side:"UP",now:1000,ask:60,edgeC:3,
  entries:[{side:"UP",ask:62,t:970,cushionBps:2}],cushionBps:2});
ok("cluster repeat <45s blocked",g.block&&/cluster guard/.test(g.reason),g.reason);
g=K.averagingGuard({side:"UP",now:1100,ask:54,edgeC:3,
  entries:[{side:"UP",ask:62,t:900,cushionBps:8}],cushionBps:2});
ok("repeat into adverse >=6c blocked (1 prior)",g.block&&/averaging/.test(g.reason),g.reason);
g=K.averagingGuard({side:"UP",now:1100,ask:66,edgeC:3,structure:"uptrend HH/HL",
  entries:[{side:"UP",ask:62,t:900,cushionBps:2}],cushionBps:6});
ok("adding to winning confirmed trend allowed",!g.block,JSON.stringify(g.why));
g=K.averagingGuard({side:"UP",now:1100,ask:50,edgeC:3,
  entries:[{side:"UP",ask:70,t:800,cushionBps:10},{side:"UP",ask:62,t:900,cushionBps:6}],cushionBps:0});
ok("stacked UPs into crash blocked",g.block,g.reason);
// DNA Builder mix-match source/state
const seg=(dir,body)=>({dir,bodyBps:body});
const dnaUp=Array.from({length:15},()=>seg(1,6));
const dnaDn=Array.from({length:15},()=>seg(-1,-6));
const pure2=app.slice(app.indexOf("function lpDnaSegLabel"),app.indexOf("function lpSellPlan"));
const ctx2={};new Function("ctx",pure2+";ctx.f={lpDnaBuildStrip,lpDnaBuildVisual};")(ctx2);
let strip=ctx2.f.lpDnaBuildStrip({elapsed:5,clones:[
 {stability:90,source:"recorded",close:1700000000,up:true,dna:dnaUp},
 {stability:80,source:"kalshi-history",close:1690000000,up:true,dna:dnaUp},
 {stability:60,source:"recorded",up:false,dna:dnaDn}]});
ok("builder segment source mix-match",strip.length===10&&strip[0].src&&strip[0].src.kind==="mix"&&strip[0].src.n===2,JSON.stringify(strip[0].src));
ok("builder runner-up shown",!!strip[0].runner&&strip[0].runner.pct>0,JSON.stringify(strip[0].runner));
let vis=ctx2.f.lpDnaBuildVisual({actual:[seg(1,6),seg(1,2),seg(-1,-6)],strip:[],elapsed:3,
 preds:{0:{i:0,label:"up-medium",dir:1,conf:70,src:{kind:"clone",rank:1}},
        1:{i:1,label:"up-large",dir:1,conf:60,src:{kind:"mix",n:2}},
        2:{i:2,label:"up-small",dir:1,conf:55,src:{kind:"dynamic"}}}});
ok("builder states matched/partial/miss",vis.cells[0].state==="matched"&&vis.cells[1].state==="partial"&&vis.cells[2].state==="miss",
 vis.cells.slice(0,3).map(c=>c.state).join(","));
ok("builder legend/source GUI",app.includes("Source templates:")&&app.includes("MIX×n = blended clones")&&
 qolCss.includes(".bld-st-matched")&&qolCss.includes(".bld-confbar"));
// Follow regression: repeated frames must not drift (user diagnosis)
let yPanF=0, axisF=null, driftOk=true;
for(let frame=0;frame<60;frame++){
  const target=[49050,49200];
  axisF=axisF?f.lpAxisAutoFit(axisF[0],axisF[1],target[0],target[1],{}):target;
  axisF=f.lpAxisOccupancy(axisF[0],axisF[1],49065,49180,1);
  const yw2=f.lpYAxisWindow(axisF[0],axisF[1],49350,yPanF,true);
  axisF=[yw2[0],yw2[1]]; yPanF=yw2[2];
  if(yPanF!==0||!yw2[3])driftOk=false;
}
ok("Follow live: price visible, yPan never accumulates",driftOk&&axisF[1]>=49350,
  "axis="+axisF.map(Math.round).join("-")+" yPan="+yPanF);
let ywH=f.lpYAxisWindow(49050,49200,49100,0,false);
ok("Follow off/history: axis untouched by live price",ywH[0]===49050&&ywH[1]===49200&&ywH[2]===0);
ok("Follow only live in draw (history gated)",app.includes("V.yFollow && !pannedBack"));
console.log("\nTEST-V622 "+pass+" PASS "+fail+" FAIL");process.exit(fail?1:0);
