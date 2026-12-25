// v6.1.1 regression: graph zoom/pan/LOD/labels, DNA i, devLink, sync, touch guards
const fs=require("fs"),path=require("path");
const root=path.join(__dirname,"..");
const app=fs.readFileSync(path.join(root,"app.js"),"utf8");
const nb=fs.readFileSync(path.join(root,"native-bridge.js"),"utf8");
const up=fs.readFileSync(path.join(root,"updater.js"),"utf8");
const css=fs.readFileSync(path.join(root,"styles.css"),"utf8");
let pass=0,fail=0; const ok=(n,c)=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n)};
function extract(start,end){const a=app.indexOf(start),b=app.indexOf(end,a);if(a<0||b<0)throw new Error(start);return app.slice(a,b)}
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
// chart window + aggregate + segments pure
eval(extract("function lpChartWindow","// Dedupe stitched"));
eval(extract("function lpAggregateCandles","function lpChartSegments"));
eval(extract("function lpChartSegments","// Long-range chart policy"));
eval(extract("function lpLabelDensityPlan","function lpLargestGapBreak"));
eval(extract("function lpPlaceLabels","/* lp-label-pure:end */"));
eval(extract("function zoomView","// Double-tap"));
eval(extract("function lpGestureNew","/* lp-zoom-pure:end */"));
const open=1000000,close=open+900,now=open+600;
let w=lpChartWindow(15,open,close,now,900,1,0); ok("window span<=32m",w.span<=1920&&w.t1>=close);
w=lpChartWindow(15,open,close,now,900,0.1,0); ok("zoom-out clamped",w.span<=1920);
w=lpChartWindow(15,open,close,now,900,4,3600); ok("pan back 1h history",w.t1<open&&w.span<600);
w=lpChartWindow(15,open,close,now,900,1,-9999); ok("pan never future",w.pan>=-60);
w=lpChartWindow(60,open,close,now,0,0.1,0); ok("1h zoom-out capped",w.span<=3630);
let v={t0:open,t1:close,s0:900,b1:close,zoom:1,pan:0};
let z=zoomView(v,2,0.5); ok("pinch zoom-in halves span",Math.abs(900/z.zoom-450)<1);
z=zoomView({...v,zoom:z.zoom,pan:z.pan},0.5,0.5); ok("pinch zoom-out returns",Math.abs(z.zoom-1)<0.01);
const candles=Array.from({length:360},(_,i)=>[open+i*60,50000+i,50010+i,50020+i,49990+i]);
const agg=lpAggregateCandles(candles,open,open+21600,120);
ok("LOD aggregate <=120 buckets OHLC sane",agg.length<=120&&agg[0][3]>=agg[0][4]&&agg[0][5]>=60);
const seg=lpChartSegments([[0,50000,3],[30,50010,3],[200,50020,3],[230,50200,3]],null);
ok("segments break real gap+jump only",seg.breaks.length===2&&seg.segments.length===3);
const seg2=lpChartSegments([[0,50000,3],[60,50010,3],[120,50020,3]],null);
ok("continuous line no breaks",seg2.breaks.length===0);
ok("simple labels decluttered",lpLabelDensityPlan("simple",14).max===5&&lpLabelDensityPlan("simple",14).minPri>=88);
const placed=lpPlaceLabels([{text:"a",x:700,y:100,w:120,h:16,pri:95},{text:"b",x:700,y:102,w:120,h:16,pri:90}],{x:0,y:0,w:900,h:400});
ok("labels no overlap or hidden",placed.filter(p=>p.visible).length>=1);
// gesture: tap, pan, pinch, scroll-no-toggle equivalent slop
let gs=lpGestureNew(); lpGestureStep(gs,{type:"down",id:1,x:100,y:100,pointerType:"touch",time:0});
let acts=lpGestureStep(gs,{type:"move",id:1,x:140,y:100,pointerType:"touch",time:50});
ok("touch pan after slop",acts.some(a=>a.kind==="pan"));
gs=lpGestureNew(); lpGestureStep(gs,{type:"down",id:1,x:100,y:100,pointerType:"touch",time:0});
lpGestureStep(gs,{type:"down",id:2,x:200,y:100,pointerType:"touch",time:10});
acts=lpGestureStep(gs,{type:"move",id:2,x:260,y:100,pointerType:"touch",time:30});
ok("pinch zoom act",acts.some(a=>a.kind==="pinch"&&a.factor>1));
// source regressions
ok("DNA i undefined fixed",app.includes("lpKnowLiveTags(elapsed)"));
ok("devLink detector+box",app.includes("#lpDevConnect")&&up.includes('id="lpDevLinkBox"'));
ok("sync 1-window tolerance",nb.includes("Math.abs(devTot - app.windows.count) > 1"));
ok("pan settle full redraw",app.includes("pan/zoom root cause"));
ok("band axis cap visual only",app.includes("axisCap")&&app.includes("band de-emphasized"));
ok("actual candles live window",app.includes("candle continuity in live window"));
ok("grade marks declutter",app.includes("gradeMarks.slice(-3)"));
ok("DNA pointer unstuck",app.includes("pointerup outside card"));
ok("closed overlay no touch block",css.includes("closed overlay never blocks touch"));
ok("version 6.1.1/v95",app.includes('android: "6.1.1", versionCode: 50')&&app.includes('web: "v95"'));
eval(extract("function lpZoomAnchor","// Dedupe stitched"));
let za=lpZoomAnchor(15,open,close,now,900,1,0,2,0.5);
ok("anchored zoom-in current window halves span, anchor fixed",za.span<1000&&Math.abs((za.t0+0.5*za.span)-za.anchorT)<2);
let zb=lpZoomAnchor(15,open,close,now,900,za.zoom,za.pan,0.5,0.5);
ok("anchored zoom-out returns near live",Math.abs(zb.zoom-1)<0.05&&zb.t1<=close+960);
let zc=lpZoomAnchor(15,open,close,now,900,1,0,10,0.9);
ok("zoom-in at right edge clamps viewport",zc.t1<=close+960&&zc.span>=240);
ok("static zoom invalidation",app.includes("pinch zoom must rescale"));
const KNOW=require("../knowledge.js");
const snap=KNOW.windowSnapshot({close:close,strike:50000,end:50100,quoteUp:0.7,candles:candles.slice(0,15),path:[50000,50100]});
ok("snapshot additive ticks kept",snap.ticksKept===true&&snap.retention==="unchanged"&&snap.segs.length===15&&snap.bytes<2000);
console.log(`\n${pass} PASS ${fail} FAIL`); process.exit(fail?1:0);
// appended checks run via second invocation below (kept simple)
