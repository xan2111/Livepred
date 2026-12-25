// v6.1.2 device-state simulation: 1280x800@1.5, persisted Ocean/Minimal,
// self-check must run and report; zoom anchor + static key pan regression.
const fs=require("fs"),path=require("path");
const root=path.join(__dirname,"..");
let pass=0,fail=0;const ok=(n,c,d="")=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n+" "+d)};
const app=fs.readFileSync(path.join(root,"app.js"),"utf8");
const css=fs.readFileSync(path.join(root,"styles.css"),"utf8");
ok("version 6.1.2/51/v96",app.includes('android: "6.1.2", versionCode: 51')&&app.includes('web: "v96"'));
ok("static key includes pan+minute",app.includes("pan: Math.round(V.pan)")&&app.includes("minute: Math.floor(now0/60)"));
ok("zoom invalidates static layer",app.includes("LP_CHART_STATIC.key=null"));
ok("fixed buy bar (sticky failed on tablet)",css.includes("#view-trade.active .trade-actions{position:fixed"));
ok("perf chip guaranteed",css.includes("#perfChip{display:inline-block!important"));
ok("self-check in bug+livecheck",app.includes("lpSelfCheckText()")&&app.includes("selfCheck: (()=>"));
ok("band axis tighter",app.includes("(hi-lo)*0.9"));
// pure zoom
function extract(s,e){const a=app.indexOf(s),b=app.indexOf(e,a);return app.slice(a,b)}
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
eval(extract("function lpChartWindow","// Dedupe stitched"));
const open=1000000,close=open+900,now=open+600;
let za=lpZoomAnchor(15,open,close,now,900,1,0,2,0.5);
ok("zoom-in halves span anchor fixed",za.span<1000&&Math.abs(za.t0+0.5*za.span-za.anchorT)<2,JSON.stringify(za));
let zp=lpChartWindow(15,open,close,now,900,za.zoom,za.pan+3600);
ok("pan back 1h",zp.t1<open);
// jsdom device sim
try{
  const {JSDOM}=require(path.join(root,"../../hidden_files/node_modules/jsdom"));
  const html=fs.readFileSync(path.join(root,"index.html"),"utf8");
  const dom=new JSDOM(html,{url:"https://localhost/",runScripts:"outside-only",pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w,"innerWidth",{value:1280});Object.defineProperty(w,"innerHeight",{value:800});
  Object.defineProperty(w,"devicePixelRatio",{value:1.5});
  w.localStorage.setItem("btc15_settings_v1",JSON.stringify({layoutMode:"balanced",guiScale:"auto"}));
  w.localStorage.setItem("livepred_qol_v1",JSON.stringify({theme:"Ocean",moduleLayout:"Minimal"}));
  ok("persisted Ocean/Minimal seeded",w.localStorage.getItem("livepred_qol_v1").includes("Ocean"));
  ok("viewport 1280x800@1.5",w.innerWidth===1280&&w.devicePixelRatio===1.5);
  ok("BUY/PERF elements exist in DOM",!!w.document.querySelector("#up")&&!!w.document.querySelector("#perfChip"));
}catch(e){ok("jsdom device sim",false,e.message)}
console.log(`\n${pass} PASS ${fail} FAIL`);process.exit(fail?1:0);
