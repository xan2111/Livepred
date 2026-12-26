// v6.2.3 graph-drag tests: content pans inside fixed frame.
const fs=require("fs"),path=require("path"),root=path.join(__dirname,"..");
let pass=0,fail=0;const ok=(n,c,d="")=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n+(d?" — "+d:""));};
const app=fs.readFileSync(path.join(root,"app.js"),"utf8");
const html=fs.readFileSync(path.join(root,"index.html"),"utf8");
const qolCss=fs.readFileSync(path.join(root,"qol.css"),"utf8");
const nat=fs.readFileSync(path.join(root,"native-bridge.js"),"utf8");
const sw=fs.readFileSync(path.join(root,"sw.js"),"utf8");
const K=require(path.join(root,"knowledge.js"));
ok("version 6.2.3/58/v103/cache c",app.includes('android: "6.2.3", versionCode: 58')&&
  app.includes('web: "v103", cache: "20261226c"')&&html.includes("app.js?v=20261226c")&&
  !html.includes("20261226b")&&nat.includes('var VERSION = "6.2.3";')&&
  sw.includes("livepred-shell-v103")&&app.includes('LP_BUILD.android==="6.2.3"')&&K.version==="6.2.3");
const pure=app.slice(app.indexOf("/* lp-chart-pure:start"),app.indexOf("/* lp-chart-pure:end"));
const ctx={};new Function("ctx",pure+";ctx.f={lpChartPanBlit,lpYAxisWindow,lpHistoryAutoReturn};")(ctx);
const f=ctx.f;
const meta={t0:1000,t1:1900,yMin:49000,yMax:49200,L:6,T:8,PW:688,PH:392,R:66};
let b=f.lpChartPanBlit(meta,90,20);
ok("pan offset content only",Math.round(b.offPx)===69&&Math.round(b.offPy)===39,JSON.stringify(b));
ok("clip is fixed plot rect",b.clip.x===6&&b.clip.y===8&&b.clip.w===688&&b.clip.h===392);
ok("frame geometry unchanged by pan",b.frame.L===meta.L&&b.frame.T===meta.T&&b.frame.PW===meta.PW&&b.frame.PH===meta.PH&&b.shifted.L===meta.L&&b.shifted.PW===meta.PW);
ok("shifted axis values move, positions fixed",b.shifted.t0===910&&b.shifted.t1===1810&&b.shifted.yMin===49020&&b.shifted.yMax===49220);
ok("small drag no reanchor",b.reanchor===false);
b=f.lpChartPanBlit(meta,300,0);
ok("large drag reanchors (no blank strip)",b.reanchor===true,"offPx="+Math.round(b.offPx));
b=f.lpChartPanBlit(meta,0,-80);
ok("large vertical drag reanchors",b.reanchor===true,"offPy="+Math.round(b.offPy));
ok("bad meta null",f.lpChartPanBlit(null,10,10)===null&&f.lpChartPanBlit({PW:0,PH:0},1,1)===null);
ok("draw clips blit to plot",app.includes("g.rect(blit.clip.x, blit.clip.y, blit.clip.w, blit.clip.h)")&&app.includes("g.clip();\n      g.drawImage(LP_CHART_STATIC.canvas, blit.offPx, blit.offPy, w, h);"));
ok("no whole-image translate blit",!app.includes("g.drawImage(LP_CHART_STATIC.canvas, offPx, ySpanPx, w, h)"));
ok("fixed frame repainted after blit",app.includes("lpChartFixedFrame(g, w, h, blit.shifted)"));
ok("touch lock pointer capture + stopPropagation",app.includes("cv.setPointerCapture(e.pointerId)")&&app.includes('["touchstart", "touchmove"]')&&app.includes("e.stopPropagation()"));
ok("CSS touch-action none + no transform",qolCss.includes("#chart{touch-action:none!important;overscroll-behavior:contain!important;transform:none!important}"));
ok("self-check chart-drag-frame",app.includes('"chart-drag-frame"')&&app.includes("rectUnchangedDuringDrag"));
ok("Follow/history/Now preserved",app.includes("V.yFollow && !pannedBack")&&app.includes("lpHistoryAutoReturn")&&html.includes("Now · live"));
ok("caps/mirror/kill untouched markers",app.includes("mirror")&&!app.includes("v6.2.3 caps"));
console.log("\nTEST-V623 "+pass+" PASS "+fail+" FAIL");process.exit(fail?1:0);
