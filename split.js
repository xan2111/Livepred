/* Livepred v6.0 SPLIT runtime layer.
   One shared prediction core (app.js forecast/dynamic/local/DNA/confluence/
   Auto/grading) runs in both builds. This file only decides runtime
   features + performance detail; it never changes a prediction input.
   Web-lite: independent brain, app-only systems stripped.
   App: full features + worker DNA precompute + FPS-adaptive shedding. */
(function (root) {
  "use strict";
  var CORE = ["forecast", "dynamic", "local-model", "dna-matcher",
    "dna-builder", "confluence", "auto-paper", "threshold", "grading",
    "realistic-fills", "ai-memory", "saved-windows"];
  var APP_ONLY = ["native-recorder", "native-kalshi-signing", "apk-updater",
    "backdrop-media", "background-trader",
    "cloud-recorder-sync", "watchdog-native", "live-check-share"];
  function lpSplitRuntime(o) {
    o = o || {};
    if (o.build === "web-lite") return "web-lite";
    if (o.build === "app") return "app";
    if (o.native) return "app";
    return "web-lite";
  }
  function lpSplitFeatures(runtime) {
    var app = runtime === "app";
    return {core: CORE.slice(), nativeRecorder: app, nativeSigning: app,
      apkUpdater: app, mediaPlugins: false, backdropMedia: app,
      backgroundTrader: app, cloudRecorderSync: app,
      workerCompute: app, adaptiveDetail: true,
      predictions: true, autoPaper: true, dna: true, localModel: true};
  }
  // FPS-adaptive detail: shed chart labels/bands before shedding data.
  // Pure; level 0 full, 1 reduced labels, 2 minimal labels + coarser points.
  function lpAdaptiveDetail(fps, prev) {
    if (fps == null || !(fps > 0)) return prev || 0;
    // Render scale drops first (lpRenderScale <26fps); labels shed later.
    if (fps < 14) return 2;
    if (fps < 20) return Math.max(1, prev === 2 && fps < 18 ? 2 : 1);
    if (fps > 34) return 0;
    return prev || 0;
  }
  function lpAdaptivePlan(level) {
    return [{labelBudget: 14, chartMaxPoints: 520, bandSteps: 48},
      {labelBudget: 8, chartMaxPoints: 420, bandSteps: 32},
      {labelBudget: 5, chartMaxPoints: 320, bandSteps: 20}][level || 0];
  }
  // Worker DNA match: identical scoring to app.js lpDnaSegScore/Prefix/Match.
  // Used as stale-while-revalidate precompute in app; sync path remains the
  // parity fallback, so a worker failure can never change a call.
  var WORKER_SRC = [
    "function segLabel(s){if(!s)return'missing';var d=s.dir>0?'up':s.dir<0?'down':'flat';",
    "var a=Math.abs(s.bodyBps);return d+'-'+(a>=8?'large':a>=3?'medium':'small')}",
    "function segScore(a,b){if(!a||!b)return null;var L={};",
    "L.direction=a.dir===b.dir?100:(a.dir===0||b.dir===0)?45:0;",
    "L.body=Math.round(100*Math.exp(-Math.abs(a.bodyBps-b.bodyBps)/7));",
    "L.wick=Math.round(100*Math.exp(-(Math.abs(a.upWickBps-b.upWickBps)+Math.abs(a.loWickBps-b.loWickBps))/9));",
    "L.strike=(a.vsStrikeBps!=null&&b.vsStrikeBps!=null)?Math.round(100*Math.exp(-Math.abs(a.vsStrikeBps-b.vsStrikeBps)/14)):null;",
    "var ta={},tb={},tc=0,tu={};(a.tags||[]).forEach(function(t){ta[t]=1;tu[t]=1});",
    "(b.tags||[]).forEach(function(t){tb[t]=1;tu[t]=1});",
    "Object.keys(ta).forEach(function(t){if(tb[t])tc++});",
    "L.context=(Object.keys(ta).length||Object.keys(tb).length)?Math.round(100*tc/Math.max(1,Object.keys(tu).length)):null;",
    "var W={direction:38,body:24,wick:13,strike:18,context:7},num=0,den=0;",
    "for(var k in W)if(L[k]!=null){num+=L[k]*W[k];den+=W[k]}",
    "return{score:den?Math.round(num/den):0,layers:L}}",
    "function prefix(live,other,elapsed){var n=Math.max(0,Math.min(15,elapsed==null?15:elapsed));",
    "var segs=[],sum=0,cnt=0,ls={},ln={};",
    "for(var i=0;i<n;i++){var a=live&&live[i],b=other&&other[i];",
    "if(!a||!b){segs.push({i:i,state:!a?'missing':'no-template',score:null});continue}",
    "var r=segScore(a,b);segs.push({i:i,state:r.score>=65?'matched':r.score>=45?'partial':'mismatch',score:r.score,live:segLabel(a),other:segLabel(b)});",
    "sum+=r.score;cnt++;for(var k in r.layers)if(r.layers[k]!=null){ls[k]=(ls[k]||0)+r.layers[k];ln[k]=(ln[k]||0)+1}}",
    "for(var j=n;j<15;j++)segs.push({i:j,state:other&&other[j]?'forecast':'missing',score:null});",
    "var layers={};for(var k2 in ls)layers[k2]=Math.round(ls[k2]/ln[k2]);",
    "return{stability:cnt?Math.round(sum/cnt):null,compared:cnt,segs:segs,layers:layers}}",
    "function dnaMatch(live,templates,elapsed,topN,beforeOpen){var scored=[];",
    "(templates||[]).forEach(function(t){if(!t||!t.dna)return;",
    "if(beforeOpen!=null&&!(+t.close<+beforeOpen))return;",
    "var r=prefix(live,t.dna,elapsed);",
    "if(r.compared<Math.min(3,elapsed||3))return;",
    "scored.push({close:t.close,source:t.source||'tablet-recorded',stability:r.stability,up:t.up,endVsStrikeBps:t.endVsStrikeBps,quoteUp:t.quoteUp,dna:t.dna})});",
    "scored.sort(function(a,b){return b.stability-a.stability});",
    "var top=scored.slice(0,topN||25),predUp=null,endBps=null,endLo=null,endHi=null;",
    "if(top.length){var wsum=0,upW=0,ends=[];",
    "top.forEach(function(t){var w=Math.max(1,t.stability-40);wsum+=w;if(t.up)upW+=w;",
    "if(t.endVsStrikeBps!=null)ends.push(t.endVsStrikeBps)});",
    "predUp=Math.round(upW/wsum*100);ends.sort(function(a,b){return a-b});",
    "if(ends.length){endBps=ends[Math.floor(ends.length/2)];",
    "endLo=ends[Math.floor(ends.length*0.25)];",
    "endHi=ends[Math.min(ends.length-1,Math.floor(ends.length*0.75))]}}",
    "function src(list){return list.reduce(function(a,t){a[t.source==='kalshi-history'?'hist':'recorded']++;return a},{hist:0,recorded:0})}",
    "return{top:top,scanned:scored.length,predUp:predUp,endBps:endBps,endLoBps:endLo,",
    "sources:src(scored),topSources:src(top),endHiBps:endHi,thin:top.length<20}}",
    "onmessage=function(e){var d=e.data||{};try{",
    "postMessage({id:d.id,ok:true,result:dnaMatch(d.live,d.templates,d.elapsed,d.topN,d.beforeOpen)})",
    "}catch(err){postMessage({id:d.id,ok:false,error:String(err&&err.message||err)})}};"
  ].join("\n");
  var worker = null, workerSeq = 0, workerPending = {}, workerFailed = false;
  function lpWorkerDnaMatch(payload) {
    return new Promise(function (resolve) {
      if (workerFailed || typeof Worker === "undefined" ||
          typeof Blob === "undefined" || !root.URL || !URL.createObjectURL)
        return resolve(null);
      try {
        if (!worker) {
          worker = new Worker(URL.createObjectURL(
            new Blob([WORKER_SRC], {type: "text/javascript"})));
          worker.onmessage = function (e) {
            var d = e.data || {}, p = workerPending[d.id];
            if (p) { delete workerPending[d.id]; p(d.ok ? d.result : null); }
          };
          worker.onerror = function () { workerFailed = true; };
        }
        var id = ++workerSeq;
        workerPending[id] = resolve;
        worker.postMessage({id: id, live: payload.live,
          templates: payload.templates, elapsed: payload.elapsed,
          topN: payload.topN, beforeOpen: payload.beforeOpen});
        setTimeout(function () {
          if (workerPending[id]) { delete workerPending[id]; resolve(null); }
        }, 4000);
      } catch (e) { workerFailed = true; resolve(null); }
    });
  }
  // Canvas render scale: internal resolution vs CSS size (CSS upscales).
  // Setting auto = Balanced on app, Sharp on web-lite. FPS drops scale
  // steps before any feature/label shedding. Pure + testable.
  function lpRenderScale(o) {
    o = o || {};
    var setting = ["performance", "balanced", "sharp"].includes(o.setting)
      ? o.setting : (o.runtime === "app" ? "balanced" : "sharp");
    var base = {performance: 0.65, balanced: 0.85, sharp: 1}[setting];
    var cap = {performance: 1, balanced: 1.5, sharp: 2}[setting];
    var steps = 0;
    if (o.fps != null && o.fps > 0 && o.fps < 26) steps = o.fps < 18 ? 2 : 1;
    var scale = Math.max(0.5, base - steps * 0.15);
    var dpr = Math.min(o.deviceDpr || 1, cap) * scale;
    return {setting: setting, scale: Math.round(scale * 100) / 100,
      dprCap: cap, dpr: Math.round(dpr * 1000) / 1000, adaptiveSteps: steps,
      pixelsVsSharp: Math.round(scale * scale * 100)};
  }
  var api = {CORE: CORE, lpRenderScale: lpRenderScale, APP_ONLY: APP_ONLY, lpSplitRuntime: lpSplitRuntime,
    lpSplitFeatures: lpSplitFeatures, lpAdaptiveDetail: lpAdaptiveDetail,
    lpAdaptivePlan: lpAdaptivePlan, lpWorkerDnaMatch: lpWorkerDnaMatch,
    WORKER_SRC: WORKER_SRC, runtime: null, features: null};
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LP_SPLIT = api;
  if (typeof document !== "undefined") {
    var native = !!(root.Capacitor && root.Capacitor.isNativePlatform &&
      root.Capacitor.isNativePlatform());
    api.runtime = lpSplitRuntime({build: root.LP_RUNTIME_BUILD, native: native});
    api.features = lpSplitFeatures(api.runtime);
    var apply = function () {
      if (!document.body) return;
      document.body.classList.add("lp-" + api.runtime);
      document.body.dataset.lpRuntime = api.runtime;
      if (api.runtime === "web-lite") {
        var st = document.createElement("style");
        st.textContent =
          ".lp-web-lite #view-plugins,.lp-web-lite [data-app-only]," +
          ".lp-web-lite #s_cloudRec,.lp-web-lite #s_rsync," +
          ".lp-web-lite #s_lpSync,.lp-web-lite #s_bgOn" +
          "{display:none!important}";
        document.head.appendChild(st);
      }
    };
    if (document.readyState === "loading")
      document.addEventListener("DOMContentLoaded", apply);
    else apply();
  }
})(typeof window !== "undefined" ? window : globalThis);
