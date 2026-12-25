/* Livepred QoL layer: fit-all modules, settings search/presets, media plugins.
   Independent of app.js state; prefs in localStorage livepred_qol_v1. */
(function(){
"use strict";
const KEY="livepred_qol_v1";
let P={fit:true,collapsed:{},media:{},reduceMotion:false,largeText:false,aspect:"auto",dockHidden:false};
try{Object.assign(P,JSON.parse(localStorage.getItem(KEY)||"{}"));}catch(e){}
const save=()=>{try{localStorage.setItem(KEY,JSON.stringify(P));}catch(e){}};
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const esc=s=>String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
// v78: settings search (first IIFE) reaches app ST/saveST via the bridge,
// so restoring pre-search layout actually persists.
const ST=new Proxy({},{get:(_,k)=>{const a=window.__lpAppState||{};return a.ST?a.ST[k]:undefined;},
  set:(_,k,v)=>{const a=window.__lpAppState||{};if(a.ST)a.ST[k]=v;return true;}});
const saveST=()=>{const a=window.__lpAppState||{};if(a.saveST)a.saveST();};

/* lp-pure:start — pure logic, extracted verbatim by synthetic tests */
// Settings search plan. Input tree nodes: {title, text, always, children[]}
// title = section header text, text = node's own searchable text (rows),
// always = unit stays visible even with no match (holds the search bar).
// Output mirrors input: {visible, open, items:[child plans], matchCount}.
// A title match shows the whole section; otherwise only matching
// rows/children show and only sections containing a match open.
// Empty query = everything visible, open state left to caller (open:null).
function lpSettingsSearchPlan(nodes,q){
  q=String(q||"").trim().toLowerCase();
  const walk=(n)=>{
    const kids=(n.children||[]).map(walk);
    if(!q)return{visible:true,open:null,items:kids,matchCount:0};
    const titleHit=!!(n.title&&n.title.toLowerCase().includes(q));
    const ownHit=!!(n.text&&n.text.toLowerCase().includes(q));
    let count=(ownHit?1:0)+kids.reduce((s,k)=>s+k.matchCount,0);
    if(titleHit){ // whole section matches: show all descendants
      const showAll=(k)=>({visible:true,open:true,items:k.items.map(showAll),matchCount:k.matchCount});
      return{visible:true,open:true,items:kids.map(showAll),matchCount:Math.max(count,1)};
    }
    const anyKid=kids.some(k=>k.visible);
    return{visible:!!(n.always||ownHit||anyKid),open:!!(ownHit||anyKid),items:kids,matchCount:count};
  };
  return (nodes||[]).map(walk);
}
// Quote-proxy health-test result mapping (plain language).
function lpProxyTestResult(r){
  r=r||{};
  if(r.error==="timeout")return{ok:false,kind:"unreachable",message:"No answer within 8 seconds — proxy unreachable. Check it's running/deployed, then Test again. Quotes keep using Cloudflare meanwhile."};
  if(r.error)return{ok:false,kind:"unreachable",message:"Couldn't reach that URL — check it's copied exactly and the proxy is running. Quotes keep using Cloudflare meanwhile."};
  if(r.status===401||r.status===403)return{ok:false,kind:"wrong",message:r.mode==="supabase"
    ?"Reached Supabase but it refused (HTTP "+r.status+") — turn OFF “Verify JWT” in the function settings, then Test again."
    :"Reached something, but it refused (HTTP "+r.status+") — that's not the Livepred proxy answering. Check the URL."};
  if(r.status===404)return{ok:false,kind:"wrong",message:"That address answered “not found” (404) — wrong URL, or the function isn't deployed yet."};
  if(r.status>=400)return{ok:false,kind:"wrong",message:"Proxy answered with an error (HTTP "+r.status+") — check the setup steps, then Test again."};
  if(r.json&&r.json.ok===true)return{ok:true,kind:"works",message:"✓ Proxy works — public quotes will use it and save ~5.7k Cloudflare invocations/day. Worker stays as automatic fallback."};
  return{ok:false,kind:"wrong",message:"Something answered, but it isn't the Livepred quote proxy — check you pasted the right URL."};
}
function lpProxyModeInfer(mode,url){
  if(["off","supabase","home"].includes(mode))return mode;
  return url?(/supabase\.co/i.test(url)?"supabase":"home"):"off";
}
window.__lpSettingsSearchPlan=lpSettingsSearchPlan;
window.__lpProxyTestResult=lpProxyTestResult;
window.__lpProxyModeInfer=lpProxyModeInfer;
// v71 GUI pass: short visible hint (<=8 words); full text in expander.
// Dangerous settings keep their full warning visible, never collapsed.
function lpShortHint(text){
  const words=String(text||"").trim().split(/\s+/).filter(Boolean);
  return words.length<=8?words.join(" "):words.slice(0,8).join(" ")+"…";
}
function lpHintIsDanger(text){
  return /mirror|kill switch|real money|REAL MONEY|private key|uninstall/i.test(String(text||""));
}
window.__lpShortHint=lpShortHint;
window.__lpHintIsDanger=lpHintIsDanger;
// v83: Fit toolbar closable once set (tablet). Hidden dock -> header
// chip + Settings toggle are the reopen paths; choice persists in P.
function lpDockVisibility(hidden){return{dock:!hidden,chip:!!hidden};}
window.__lpDockVisibility=lpDockVisibility;
/* lp-pure:end */

/* ---------- v71 GUI text pass: tiles/chips/short hints everywhere ----
   Long setting hints -> short hint + What is this? expander (full text
   stays in DOM, so settings search still finds it). Module subs become
   one line (CSS ellipsis + title). Settings section headers get a
   row-count chip. Idempotent; IDs/controls untouched. */
function lpGuiTextPass(){
  $$(".srow small").forEach(sm=>{
    if(sm.dataset.lpGui)return;
    const text=sm.textContent.trim();
    if(text.length<=90||lpHintIsDanger(text)){sm.dataset.lpGui="keep";return;}
    sm.dataset.lpGui="1";
    const short=document.createElement("span");
    short.className="lp-hint-short"; short.textContent=lpShortHint(text);
    const det=document.createElement("details");
    det.className="lp-details";
    const sum=document.createElement("summary"); sum.textContent="What is this?";
    const body=document.createElement("div"); body.className="tiny"; body.textContent=text;
    det.appendChild(sum); det.appendChild(body);
    sm.replaceWith(short,det);
  });
  $$(".sec-s").forEach(el=>{ if(el.textContent.trim()) el.title=el.textContent.trim(); });
  $$("#settingsCard .set > details, #settingsCard .set > div").forEach(sec=>{
    const head=sec.tagName==="DETAILS"?sec.querySelector(":scope > summary")
      :sec.querySelector(":scope > .set-g");
    if(!head||head.dataset.lpChip)return;
    const n=sec.querySelectorAll(".srow").length;
    if(!n)return;
    head.dataset.lpChip="1";
    const chip=document.createElement("span");
    chip.className="chip lp-set-count"; chip.textContent=" · "+n+(n===1?" setting":" settings");
    head.appendChild(chip);
  });
}
window.__lpGuiTextPass=lpGuiTextPass;


/* ---------- Modules: fit all on screen ---------- */
const MODULES=[["beginnerCard","Beginner"],["oracleCard","Oracle"],["proofCard","Proof"],["callCard","Call"],["tellCard","Teller"],["coachCard","Coach"],["aiCard","AI"],["autoCard","Auto"],["forecasterCard","Forecast"],["localCard","Local"],["patCard","Patterns"],["eventsCard","Events"],["learnCard","Learning"],["settleCard","Settlement"],["ctxCard","Context"],["dnaCard","DNA"],["boardCard","Board"],["whaleCard","Whales"],["gfSystemCard","System"],["settingsCard","Settings"]];
window.__lpQolModuleIds=MODULES.map(m=>m[0]); // v75: was __lpModuleIds — clobbered app.js function, healthData threw, readiness blanked
function lpSplitViewport(w,h){return (w!=null?w:window.innerWidth)<640||(h!=null?h:window.innerHeight)<640;}
function applyFit(){
  document.body.dataset.split=lpSplitViewport()?"1":"0";
  document.body.classList.toggle("fit-mods",!!P.fit);
  document.body.classList.toggle("qol-reduce-motion",!!P.reduceMotion);
  document.body.classList.toggle("qol-large-text",!!P.largeText);
  document.body.dataset.aspect=P.aspect||"auto";
  MODULES.forEach(([id])=>{const el=document.getElementById(id);if(el)el.classList.toggle("qol-collapsed",!!P.collapsed[id]);});
  const b=$("#qolFitBtn"); if(b){b.textContent=P.fit?"Fit: ON":"Fit: OFF";b.classList.toggle("on",!!P.fit);}
  const vis=lpDockVisibility(P.dockHidden);
  const dock=$("#modDock"); if(dock)dock.hidden=!vis.dock;
  const chip=$("#qolDockChip"); if(chip)chip.hidden=!vis.chip;
  const dt=$("#qolDockToggle"); if(dt)dt.checked=vis.dock;
}
let lpResizeT=null,lpLastW=window.innerWidth,lpLastH=window.innerHeight;
function lpOnViewportChange(){
  const w=window.innerWidth,h=window.innerHeight;
  if(Math.abs(w-lpLastW)<2&&Math.abs(h-lpLastH)<2)return;
  lpLastW=w;lpLastH=h;
  clearTimeout(lpResizeT);
  lpResizeT=setTimeout(()=>{applyFit();try{window.dispatchEvent(new Event("resize"));}catch(e){}},120);
}
window.addEventListener("resize",lpOnViewportChange);
window.addEventListener("orientationchange",lpOnViewportChange);
if(window.visualViewport)window.visualViewport.addEventListener("resize",lpOnViewportChange);
function buildDock(){
  const side=$("#sidePanel"); if(!side||$("#modDock"))return;
  const dock=document.createElement("div");dock.id="modDock";
  dock.innerHTML='<button id="qolFitBtn" type="button"></button><select id="qolAspect" aria-label="Screen aspect preset"><option value="auto">Auto screen</option><option value="phone">Phone</option><option value="tablet">Tablet</option><option value="16-9">16:9</option><option value="4-3">4:3</option><option value="ultrawide">Ultrawide</option><option value="chart-focus">Chart focus</option><option value="modules-focus">Modules focus</option></select><button id="qolExpand" type="button">Expand all</button><button id="qolCollapse" type="button">Collapse all</button><button id="qolDockHide" type="button" title="Hide Fit toolbar (reopen from header chip or Settings)">✕ Hide toolbar</button>';
  side.prepend(dock);
  // Header chip: only visible while toolbar hidden, one tap reopens.
  if(!$("#qolDockChip")){
    const chip=document.createElement("button");
    chip.id="qolDockChip";chip.type="button";chip.className="tag";
    chip.textContent="Fit toolbar";chip.title="Show Fit toolbar";
    chip.hidden=!P.dockHidden;
    chip.onclick=()=>{P.dockHidden=false;save();applyFit();};
    const hr=document.querySelector("header .hr");
    if(hr)hr.prepend(chip);else side.prepend(chip);
  }
  $("#qolDockHide").onclick=()=>{P.dockHidden=true;save();applyFit();};
  $("#qolFitBtn").onclick=()=>{P.fit=!P.fit;save();applyFit();};
  const asp=$("#qolAspect");asp.value=P.aspect||"auto";asp.onchange=()=>{P.aspect=asp.value;save();applyFit();window.dispatchEvent(new Event("resize"));};
  const notifyAll=(collapsed)=>{try{window.dispatchEvent(new CustomEvent("lp-modules-collapsed",{detail:{collapsed}}));}catch(e){}};
  $("#qolExpand").onclick=()=>{P.collapsed={};save();applyFit();notifyAll(false);};
  $("#qolCollapse").onclick=()=>{MODULES.forEach(([id])=>P.collapsed[id]=true);save();applyFit();notifyAll(true);};
  // App module system (Expand buttons / Settings) keeps this state in sync,
  // otherwise Expand all here left app-collapsed modules stuck shut (v50).
  window.addEventListener("lp-modules-collapsed",e=>{
    const collapsed=!!(e.detail&&e.detail.collapsed);
    if(collapsed)MODULES.forEach(([id])=>P.collapsed[id]=true);else P.collapsed={};
    save();applyFit();
  });
  window.addEventListener("lp-module-collapsed",e=>{
    if(!e.detail||!e.detail.id)return;
    P.collapsed[e.detail.id]=!!e.detail.collapsed;save();applyFit();
  });
  // v72: header tap-to-fold via delegation so dynamically inserted
  // modules (gfSystemCard, future cards) work without re-binding.
  if(!window.__lpQolHeaderDelegated){window.__lpQolHeaderDelegated=1;
    let __lpDown=null;
    document.addEventListener("pointerdown",e=>{__lpDown={x:e.clientX,y:e.clientY,t:Date.now()};},true);
    document.addEventListener("click",e=>{
      if(__lpDown&&(Math.hypot(e.clientX-__lpDown.x,e.clientY-__lpDown.y)>10||Date.now()-__lpDown.t>700)){__lpDown=null;return;}
      __lpDown=null;
      const head=e.target.closest&&e.target.closest("#sidePanel .card .sec-h");
      if(!head||e.target.closest("button,input,select,a,label,details"))return;
      const card=head.closest(".card");if(!card||!card.id||card.id==="settingsCard")return;
      if(card.dataset.lpQolBound)return; // per-module binding below handles it
      P.collapsed[card.id]=!P.collapsed[card.id];save();applyFit();
      try{window.dispatchEvent(new CustomEvent("lp-module-collapsed",{detail:{id:card.id,collapsed:!!P.collapsed[card.id]}}));}catch(_){}
    });}
  // Tap a module header to fold/unfold it (keyboard + screen-reader accessible)
  MODULES.forEach(([id])=>{const el=document.getElementById(id);if(!el)return;
    el.dataset.lpQolBound="1";
    const head=el.querySelector(".sec-h")||el.querySelector("summary"); if(!head)return;
    if(id==="settingsCard")return; // native details toggle
    const bodyId=id+"-body";
    const sync=()=>{const c=!!P.collapsed[id];head.setAttribute("aria-expanded",String(!c));};
    head.title="Tap to fold / unfold";
    head.setAttribute("role","button");head.setAttribute("tabindex","0");head.setAttribute("aria-controls",bodyId);
    sync();
    const toggle=()=>{P.collapsed[id]=!P.collapsed[id];save();applyFit();sync();
      try{window.dispatchEvent(new CustomEvent("lp-module-collapsed",{detail:{id,collapsed:!!P.collapsed[id]}}));}catch(e){}};
    let __down=null;
    head.addEventListener("pointerdown",e=>{__down={x:e.clientX,y:e.clientY,t:Date.now()};});
    head.addEventListener("click",e=>{
      if(e.target.closest("button,input,select,a,label"))return;
      if(__down&&(Math.hypot(e.clientX-__down.x,e.clientY-__down.y)>10||Date.now()-__down.t>700)){__down=null;return;}
      __down=null;
      if(window.__lpPreserveScroll)window.__lpPreserveScroll(toggle,el);else toggle();
    });
    head.addEventListener("keydown",e=>{
      if(e.target!==head)return;
      if(e.key==="Enter"||e.key===" "){e.preventDefault();toggle();}
    });
  });
  applyFit();
}

/* ---------- Settings QoL: search, presets, toggles ---------- */
function setVal(id,v){const el=document.getElementById(id);if(!el)return;el.value=v;el.dispatchEvent(new Event("change",{bubbles:true}));el.dispatchEvent(new Event("input",{bubbles:true}));}
function setCheck(id,v){const el=document.getElementById(id);if(!el||el.checked===v)return;el.checked=v;el.dispatchEvent(new Event("change",{bubbles:true}));}
const PRESETS={
  conservative(){setVal("s_edge",4);setVal("s_amax",3);setVal("s_wcThreshold",0.03);},
  balanced(){setVal("s_edge",3);setVal("s_amax",6);setVal("s_wcThreshold",0.03);},
  strict(){setVal("s_edge",5);setVal("s_amax",2);setVal("s_wcThreshold",0.02);}
};
function buildSettingsQoL(){
  const card=$("#settingsCard .set"); if(!card||$("#qolSettings"))return;
  const bar=document.createElement("div");bar.id="qolSettings";
  bar.innerHTML=`<div class="set-g">Quick settings</div>
  <div class="qol-bar lp-searchbar"><span class="lp-search-ico" aria-hidden="true">🔍</span><input type="search" id="qolSearch" placeholder="Search settings… e.g. cooldown, forecast, whale" aria-label="Search settings">
  <button type="button" id="qolClear">Clear</button></div>
  <div class="tiny" id="lpSetSearchInfo" aria-live="polite"></div>
  <label class="srow"><span>Trading preset</span><select id="qolPreset"><option value="">Choose…</option><option value="conservative">Conservative</option><option value="balanced">Balanced</option><option value="strict">Strict forecast</option></select></label>
  <label class="srow"><span>Fit all modules on screen<small>2-column compact modules, tap headers to fold</small></span><input type="checkbox" class="sw" id="qolFitToggle"></label>
  <label class="srow"><span>Show Fit toolbar<small>Fit/aspect/expand-collapse dock above modules; hide it from the dock once set, reopen here or via header chip</small></span><input type="checkbox" class="sw" id="qolDockToggle"></label>
  <label class="srow"><span>Reduce motion<small>Turn off animations</small></span><input type="checkbox" class="sw" id="qolMotion"></label>
  <label class="srow"><span>Larger text<small>Easier reading on phone</small></span><input type="checkbox" class="sw" id="qolLarge"></label>
  <div class="qol-bar"><button type="button" id="qolTop">Back to top</button><button type="button" id="qolCopyDiag">Copy quick status</button></div>`;
  card.prepend(bar);
  const fit=$("#qolFitToggle");fit.checked=!!P.fit;fit.onchange=()=>{P.fit=fit.checked;save();applyFit();};
  const dockT=$("#qolDockToggle");dockT.checked=!P.dockHidden;dockT.onchange=()=>{P.dockHidden=!dockT.checked;save();applyFit();};
  const mo=$("#qolMotion");mo.checked=!!P.reduceMotion;mo.onchange=()=>{P.reduceMotion=mo.checked;save();applyFit();};
  const lg=$("#qolLarge");lg.checked=!!P.largeText;lg.onchange=()=>{P.largeText=lg.checked;save();applyFit();};
  $("#qolPreset").onchange=e=>{if(PRESETS[e.target.value])PRESETS[e.target.value]();};
  $("#qolTop").onclick=()=>window.scrollTo({top:0,behavior:P.reduceMotion?"auto":"smooth"});
  $("#qolCopyDiag").onclick=async()=>{
    const txt="Livepred "+new Date().toLocaleString()+"\n"+($("#fcSub")?.textContent||"")+"\n"+($("#autoSub")?.textContent||"");
    try{await navigator.clipboard.writeText(txt);}catch(e){}
  };
  const search=$("#qolSearch");
  // v47 search fix. Root cause of "search opens everything": the old filter
  // set d.open=true on every section whose full text matched, the app's
  // ontoggle handler persisted that to ST.setOpen, and clearing the search
  // never restored it — so one search permanently opened all sections.
  // Now: snapshot open state when a search starts, suppress persistence
  // while searching (window.__lpSetSearching, checked in app.js ontoggle),
  // open only sections containing matches, restore exactly on clear.
  let preSearch=null; // {open:Map(el->bool), setOpen:{...}}
  const setRoot=()=>$("#settingsCard .set");
  // Build a plan tree from the live DOM. Units = top-level children of .set;
  // items = their element children (rows, bars, nested details, blocks).
  const nodeOf=(el,isUnit)=>{
    const isDetails=el.tagName==="DETAILS";
    const head=isDetails?el.querySelector(":scope > summary"):el.querySelector(":scope > .set-g");
    const title=head?(el.dataset&&el.dataset.setName)||head.textContent.trim():"";
    const kids=[...el.children].filter(c=>c!==head&&!c.classList.contains("lp-searchbar")&&c.id!=="lpSetSearchInfo");
    const itemNodes=kids.map(c=>{
      if(c.tagName==="DETAILS")return{el:c,...nodeOf(c,false)};
      const sub=[...c.children].filter(x=>x.classList&&(x.classList.contains("srow")||x.tagName==="DETAILS"));
      if(sub.length&&!c.classList.contains("srow"))
        return{el:c,title:"",text:"",children:sub.map(s=>s.tagName==="DETAILS"?{el:s,...nodeOf(s,false)}:{el:s,title:"",text:s.textContent,children:[]})};
      return{el:c,title:"",text:c.textContent,children:[]};
    });
    return{title,text:isDetails?"":(head?"":el.textContent),always:el.id==="qolSettings",children:itemNodes};
  };
  const applyPlan=(el,plan,isUnit)=>{
    el.classList.toggle("qol-hide",!plan.visible);
    if(el.tagName==="DETAILS"&&plan.open!==null)el.open=plan.open;
    const head=el.tagName==="DETAILS"?el.querySelector(":scope > summary"):el.querySelector(":scope > .set-g");
    const kids=[...el.children].filter(c=>c!==head&&!c.classList.contains("lp-searchbar")&&c.id!=="lpSetSearchInfo");
    kids.forEach((c,i)=>{
      const cp=plan.items[i]; if(!cp)return;
      if(c.tagName==="DETAILS"){applyPlan(c,cp,false);return;}
      const sub=[...c.children].filter(x=>x.classList&&(x.classList.contains("srow")||x.tagName==="DETAILS"));
      if(sub.length&&!c.classList.contains("srow")&&cp.items.length===sub.length){
        c.classList.toggle("qol-hide",!cp.visible);
        sub.forEach((s,j)=>{const sp=cp.items[j];if(!sp)return;
          if(s.tagName==="DETAILS")applyPlan(s,sp,false);else s.classList.toggle("qol-hide",!sp.visible);});
      }else c.classList.toggle("qol-hide",!cp.visible);
    });
  };
  const filter=()=>{
    const root=setRoot(); if(!root)return;
    const q=search.value.trim().toLowerCase();
    const info=$("#lpSetSearchInfo");
    if(!q){
      // Restore exactly: visibility, open state, and persisted setOpen.
      root.querySelectorAll(".qol-hide").forEach(el=>el.classList.remove("qol-hide"));
      root.querySelectorAll(".lp-search-hit").forEach(el=>el.classList.remove("lp-search-hit"));
      if(preSearch){
        preSearch.open.forEach((wasOpen,el)=>{el.open=wasOpen;});
        try{ST.setOpen=preSearch.setOpen;saveST();}catch(e){}
        preSearch=null;
      }
      window.__lpSetSearching=false;
      if(window.__lpSettingsCollapseSync)window.__lpSettingsCollapseSync();
      if(info)info.textContent="";
      return;
    }
    if(!preSearch){
      const open=new Map();
      root.querySelectorAll("details").forEach(d=>open.set(d,d.open));
      let setOpen={}; try{setOpen=JSON.parse(JSON.stringify(ST.setOpen||{}));}catch(e){}
      preSearch={open,setOpen};
    }
    window.__lpSetSearching=true;
    const units=[...root.children];
    const tree=units.map(u=>nodeOf(u,true));
    const plans=lpSettingsSearchPlan(tree,q);
    units.forEach((u,i)=>applyPlan(u,plans[i],true));
    // v75: nested matches (Share live check inside Data feeds) must become
    // visible — unhide ancestors, open sections, highlight, scroll to hit.
    root.querySelectorAll(".lp-search-hit").forEach(el=>el.classList.remove("lp-search-hit"));
    let firstHit=null;
    root.querySelectorAll("*").forEach(el=>{
      if(el.children.length||el.tagName==="SCRIPT"||el.tagName==="STYLE")return;
      const txt=(el.textContent||"").trim();
      if(!txt||txt.length>160||!txt.toLowerCase().includes(q))return;
      let node=el;
      while(node&&node!==root){
        if(node.classList)node.classList.remove("qol-hide");
        if(node.style&&node.style.display==="none")node.style.display="";
        if(node.tagName==="DETAILS")node.open=true;
        node=node.parentElement;
      }
      const host=el.closest("#lpLiveCheckBox")||el.closest(".srow,button,.fc-tile,div")||el;
      host.classList.add("lp-search-hit");
      if(!firstHit)firstHit=host;
    });
    if(firstHit&&firstHit.scrollIntoView){
      try{firstHit.scrollIntoView({block:"center",behavior:"smooth"});}
      catch(e){try{firstHit.scrollIntoView();}catch(e2){}}
    }
    const total=plans.reduce((s,p)=>s+p.matchCount,0);
    if(info)info.textContent=total?total+" matching setting"+(total===1?"":"s")+" — clear search to restore your sections."
                                   :"No settings match “"+search.value.trim()+"”. Try a shorter word, or clear the search.";
  };
  search.addEventListener("input",filter);
  search.addEventListener("keydown",e=>{if(e.key==="Escape"){search.value="";filter();}});
  $("#qolClear").onclick=()=>{search.value="";filter();search.focus();};
}

/* ---------- Media plugins: SoundCloud / Spotify / YouTube ---------- */
function embedUrl(kind,url){
  try{
    const u=new URL(url.trim());
    if(kind==="soundcloud"&&/(^|\.)(soundcloud\.com|snd\.sc)$/.test(u.hostname))
      return "https://w.soundcloud.com/player/?url="+encodeURIComponent(u.href)+"&color=%230052ff&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=true&visual=false";
    if(kind==="spotify"&&u.hostname==="open.spotify.com"){
      const parts=u.pathname.split("/").filter(Boolean);
      if(parts.length>=2)return "https://open.spotify.com/embed/"+parts[0]+"/"+parts[1]+"?utm_source=generator";
    }
    if(kind==="youtube"&&/(^|\.)(youtube\.com|youtu\.be)$/.test(u.hostname)){
      let id=u.searchParams.get("v")||u.pathname.split("/").filter(Boolean).pop();
      const list=u.searchParams.get("list");
      if(list)return "https://www.youtube-nocookie.com/embed/videoseries?list="+encodeURIComponent(list);
      if(id)return "https://www.youtube-nocookie.com/embed/"+encodeURIComponent(id);
    }
  }catch(e){}
  return "";
}
const MEDIA=[
 ["soundcloud","🎧","SoundCloud","Paste a SoundCloud track, set, or playlist link. Plays inside Livepred, no account needed for public tracks.","https://soundcloud.com/…"],
 ["spotify","🟢","Spotify","Paste a Spotify track, album, or playlist link. Preview/embed player; full playback depends on your Spotify login.","https://open.spotify.com/playlist/…"],
 ["youtube","▶️","YouTube","Paste a YouTube video or playlist link to watch/listen while trading.","https://youtube.com/watch?v=…"]
];
function buildMedia(){
  const view=$("#view-plugins"); if(!view||$("#mediaPlugins"))return;
  const card=document.createElement("div");card.className="card";card.id="mediaPlugins";
  card.innerHTML=`<div class="sec-h"><div><div class="sec-t">Media Plugins</div><div class="sec-s">Music/video while you trade. Links are saved only on this device; players load only when you tap Load.</div></div></div>
  <div class="pg-grid">`+MEDIA.map(([kind,ico,name,desc,ph])=>`
    <div class="pg-card media-plugin" data-kind="${kind}">
      <div class="pg-head"><div style="display:flex;gap:10px;align-items:center"><div class="pg-ico">${ico}</div><div><b>${name}</b><div class="tiny" data-state>${P.media[kind]?"Saved link ready":"Not loaded"}</div></div></div><span class="chip a">embed</span></div>
      <div class="pg-desc">${desc}</div>
      <input type="url" inputmode="url" placeholder="${ph}" value="${esc(P.media[kind]||"")}" aria-label="${name} link">
      <div class="qol-bar"><button type="button" data-load>Load player</button><button type="button" data-open>Open link</button><button type="button" data-copy>Copy link</button><button type="button" data-clear>Clear</button></div>
      <div data-slot></div>
    </div>`).join("")+"</div>";
  view.appendChild(card);
  $$(".media-plugin",card).forEach(box=>{
    const kind=box.dataset.kind,input=$("input",box),slot=$("[data-slot]",box),state=$("[data-state]",box);
    $("[data-load]",box).onclick=async()=>{
      let src=embedUrl(kind,input.value);
      if(kind==="soundcloud"&&src){state.textContent="Resolving SoundCloud link…";
        try{const ck="lp_oembed_"+input.value.trim();let cached=null;
          try{cached=JSON.parse(localStorage.getItem(ck)||"null");}catch(e){}
          if(cached&&cached.src&&Date.now()-cached.at<7*86400000)src=cached.src;
          else{let r=await fetch("/api/oembed?url="+encodeURIComponent(input.value.trim())); if(!r.ok) r=await fetch("https://soundcloud.com/oembed?format=json&url="+encodeURIComponent(input.value.trim()));
          if(r.ok){const j=await r.json();const m=/src="([^"]+)"/.exec(j.html||"");
            if(m){src=m[1].replace(/&amp;/g,"&");try{localStorage.setItem(ck,JSON.stringify({src,at:Date.now()}));}catch(e){}}}}}catch(e){}}
      if(!src){state.textContent="That link doesn't look like a "+kind+" link";return;}
      P.media[kind]=input.value.trim();save();
      slot.innerHTML=`<iframe title="${kind} player" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen class="${kind==="spotify"?"tall":""}" src="${esc(src)}"></iframe>`;
      state.textContent="Loaded";
    };
    $("[data-open]",box).onclick=()=>{const v=input.value.trim(); if(v)window.open(v,"_blank","noopener");};
    $("[data-copy]",box).onclick=async()=>{try{await navigator.clipboard.writeText(input.value.trim());state.textContent="Link copied";}catch(e){state.textContent="Copy failed";}};
    $("[data-clear]",box).onclick=()=>{input.value="";slot.innerHTML="";delete P.media[kind];save();state.textContent="Not loaded";};
  });
}


/* ---------- Module presets + color customization ---------- */
const SHOW_ID={oracleCard:"s_showOracle",proofCard:"s_showProof",callCard:"s_calls",tellCard:"s_tell",coachCard:"s_showCoach",aiCard:"s_showAI",autoCard:"s_showAuto",forecasterCard:"s_showForecaster",patCard:"s_pat",boardCard:"s_board",whaleCard:"s_wcard"};
const LAYOUTS={
 "All modules":MODULES.map(m=>m[0]),
 "Trading focus":["beginnerCard","oracleCard","proofCard","callCard","tellCard","autoCard","forecasterCard","whaleCard"],
 "Forecast focus":["forecasterCard","localCard","callCard","patCard","boardCard"],
 "Auto watch":["autoCard","callCard","tellCard","whaleCard"],
 "Patterns":["patCard","boardCard","callCard","forecasterCard"],
 "Minimal":["oracleCard","callCard","forecasterCard"]
};
function applyLayout(name){
  const keep=new Set(LAYOUTS[name]||[]);
  MODULES.forEach(([id])=>{const sid=SHOW_ID[id];if(sid)setCheck(sid,keep.has(id));P.collapsed[id]=!keep.has(id);});
  P.fit=true;save();applyFit();
  const fit=$("#qolFitToggle");if(fit)fit.checked=true;
}
const COLOR_IDS=["s_upcolor","s_dncolor","s_accent","s_c_bg","s_c_card","s_c_txt","s_c_mut","s_c_border","s_c_side","s_c_btnUp","s_c_btnDn","s_c_lineColor","s_c_strikeColor","s_c_gridColor","s_c_axisColor","s_c_tagText","s_c_arrowUp","s_c_arrowDn","s_c_arrowFontColor","s_ghostColor","s_c_candleUp","s_c_candleDn","s_c_winShade","s_c_crosshair"];
const COLOR_PRESETS={
 "Coinbase Blue":{theme:"midnight",s_upcolor:"#05b169",s_dncolor:"#cf202f",s_accent:"#0052ff",s_c_bg:"#0a0b0d",s_c_card:"#16181d",s_c_txt:"#ffffff",s_c_mut:"#8a919e",s_c_border:"#2a2d34",s_c_side:"#101216",s_c_btnUp:"#05b169",s_c_btnDn:"#cf202f",s_c_lineColor:"#ffffff",s_c_strikeColor:"#0052ff",s_c_gridColor:"#22252c",s_c_axisColor:"#8a919e",s_ghostColor:"#7aa2ff"},
 "Livepred Pulse":{theme:"midnight",s_upcolor:"#2ee59d",s_dncolor:"#ff5a5f",s_accent:"#8b5cf6",s_c_bg:"#070b18",s_c_card:"#10172b",s_c_txt:"#f4f7ff",s_c_mut:"#94a3c7",s_c_border:"#26335c",s_c_side:"#0b1122",s_c_btnUp:"#16a34a",s_c_btnDn:"#dc2626",s_c_lineColor:"#f8fafc",s_c_strikeColor:"#f7931a",s_c_gridColor:"#1e2a4a",s_c_axisColor:"#94a3c7",s_ghostColor:"#c084fc"},
 "Neon":{theme:"oled",s_upcolor:"#39ff14",s_dncolor:"#ff2bd6",s_accent:"#00e5ff",s_c_bg:"#000000",s_c_card:"#071018",s_c_txt:"#eaffff",s_c_mut:"#7fdcff",s_c_border:"#16324a",s_c_side:"#02070c",s_c_btnUp:"#16a34a",s_c_btnDn:"#db2777",s_c_lineColor:"#00e5ff",s_c_strikeColor:"#ffe600",s_c_gridColor:"#16324a",s_c_axisColor:"#7fdcff",s_ghostColor:"#ff2bd6"},
 "Ocean":{theme:"midnight",s_upcolor:"#34d399",s_dncolor:"#f87171",s_accent:"#38bdf8",s_c_bg:"#04121f",s_c_card:"#082f49",s_c_txt:"#e0f2fe",s_c_mut:"#7dd3fc",s_c_border:"#0c4a6e",s_c_side:"#062338",s_c_btnUp:"#059669",s_c_btnDn:"#dc2626",s_c_lineColor:"#7dd3fc",s_c_strikeColor:"#38bdf8",s_c_gridColor:"#0c4a6e",s_c_axisColor:"#7dd3fc",s_ghostColor:"#a78bfa"},
 "Ember":{theme:"midnight",s_upcolor:"#4ade80",s_dncolor:"#fb7185",s_accent:"#f97316",s_c_bg:"#140805",s_c_card:"#2a1208",s_c_txt:"#fff7ed",s_c_mut:"#fdba74",s_c_border:"#431407",s_c_side:"#1c0a00",s_c_btnUp:"#16a34a",s_c_btnDn:"#e11d48",s_c_lineColor:"#fdba74",s_c_strikeColor:"#f97316",s_c_gridColor:"#431407",s_c_axisColor:"#fdba74",s_ghostColor:"#c084fc"},
 "Matrix":{theme:"oled",s_upcolor:"#00ff41",s_dncolor:"#ff3131",s_accent:"#00ff41",s_c_bg:"#000000",s_c_card:"#031007",s_c_txt:"#d1ffd6",s_c_mut:"#4ade80",s_c_border:"#14532d",s_c_side:"#010803",s_c_btnUp:"#15803d",s_c_btnDn:"#b91c1c",s_c_lineColor:"#00ff41",s_c_strikeColor:"#eab308",s_c_gridColor:"#052e12",s_c_axisColor:"#4ade80",s_ghostColor:"#22d3ee"},
 "Sunset":{theme:"slate",s_upcolor:"#a3e635",s_dncolor:"#fb7185",s_accent:"#f59e0b",s_c_bg:"#1b1025",s_c_card:"#2d1b3d",s_c_txt:"#fff7ed",s_c_mut:"#fbbf24",s_c_border:"#4c1d95",s_c_side:"#221433",s_c_btnUp:"#65a30d",s_c_btnDn:"#e11d48",s_c_lineColor:"#fde68a",s_c_strikeColor:"#f97316",s_c_gridColor:"#3b2358",s_c_axisColor:"#fbbf24",s_ghostColor:"#f472b6"},
 "Cotton Candy":{theme:"light",s_upcolor:"#059669",s_dncolor:"#e11d48",s_accent:"#ec4899",s_c_bg:"#fdf2f8",s_c_card:"#ffffff",s_c_txt:"#1f2937",s_c_mut:"#6b7280",s_c_border:"#fbcfe8",s_c_side:"#fce7f3",s_c_btnUp:"#10b981",s_c_btnDn:"#f43f5e",s_c_lineColor:"#7c3aed",s_c_strikeColor:"#f59e0b",s_c_gridColor:"#f3e8ff",s_c_axisColor:"#6b7280",s_ghostColor:"#06b6d4"},
 "Mono":{theme:"oled",s_upcolor:"#e5e5e5",s_dncolor:"#737373",s_accent:"#ffffff",s_c_bg:"#000000",s_c_card:"#111111",s_c_txt:"#f5f5f5",s_c_mut:"#a3a3a3",s_c_border:"#262626",s_c_side:"#0a0a0a",s_c_btnUp:"#404040",s_c_btnDn:"#171717",s_c_lineColor:"#ffffff",s_c_strikeColor:"#a3a3a3",s_c_gridColor:"#262626",s_c_axisColor:"#a3a3a3",s_ghostColor:"#d4d4d4"}
};
function applyColors(map){
  if(map.theme){setVal("s_theme",map.theme);setVal("accTheme",map.theme);}
  COLOR_IDS.forEach(id=>{if(map[id])setVal(id,map[id]);});
  setCheck("s_uiCustom",true);
}
function captureColors(){const o={theme:$("#s_theme")?.value};COLOR_IDS.forEach(id=>{const el=document.getElementById(id);if(el)o[id]=el.value;});return o;}
function buildPresetsColors(){
  const anchor=$("#qolSettings"); if(!anchor||$("#qolPresets"))return;
  const box=document.createElement("div");box.id="qolPresets";
  box.innerHTML=`<details class="set-cat"><summary>Modules & colors</summary>
  <label class="srow"><span>Module layout</span><select id="qolLayout"><option value="">Choose…</option>${Object.keys(LAYOUTS).map(n=>`<option>${n}</option>`).join("")}</select></label>
  <label class="srow"><span>Module</span><select id="qolModSel">${MODULES.filter(([id])=>SHOW_ID[id]).map(([id,label])=>`<option value="${id}">${label}</option>`).join("")}</select></label>
  <label class="srow"><span>Module action</span><select id="qolModAct"><option value="show">Show</option><option value="hide">Hide</option><option value="expand">Expand</option><option value="collapse">Collapse</option><option value="solo">Solo</option></select></label>
  <div class="qol-bar"><button type="button" id="qolModApply">Apply module action</button></div>
  <label class="srow"><span>Color theme</span><select id="qolColorSel"><option value="">Choose…</option>${Object.keys(COLOR_PRESETS).map(n=>`<option>${n}</option>`).join("")}</select></label>
  <label class="srow"><span>Accent</span><input type="color" id="qolAccent"></label>
  <label class="srow"><span>UP / DOWN</span><span><input type="color" id="qolUp"> <input type="color" id="qolDn"></span></label>
  <label class="srow"><span>Background / Card</span><span><input type="color" id="qolBg"> <input type="color" id="qolCard"></span></label>
  <div class="qol-bar"><select id="qolSlot"><option value="1">Slot 1</option><option value="2">Slot 2</option><option value="3">Slot 3</option></select>
  <button type="button" id="qolSlotSave">Save colors</button><button type="button" id="qolSlotLoad">Load colors</button></div>
  </details>`;
  anchor.after(box);
  $("#qolLayout",box).onchange=e=>{if(e.target.value)applyLayout(e.target.value);};
  $("#qolModApply",box).onclick=()=>{const id=$("#qolModSel",box).value,act=$("#qolModAct",box).value;
    if(act==="solo"){MODULES.forEach(([mid])=>{if(SHOW_ID[mid])setCheck(SHOW_ID[mid],mid===id);P.collapsed[mid]=mid!==id;});}
    if(act==="show")setCheck(SHOW_ID[id],true);
    if(act==="hide")setCheck(SHOW_ID[id],false);
    if(act==="expand"){setCheck(SHOW_ID[id],true);P.collapsed[id]=false;}
    if(act==="collapse")P.collapsed[id]=true;
    save();applyFit();};
  const quick=[["qolAccent","s_accent"],["qolUp","s_upcolor"],["qolDn","s_dncolor"],["qolBg","s_c_bg"],["qolCard","s_c_card"]];
  function syncQuickColors(){quick.forEach(([q,t])=>{const a=document.getElementById(q),b=document.getElementById(t);if(a&&b)a.value=b.value;});}
  $("#qolColorSel",box).onchange=e=>{if(COLOR_PRESETS[e.target.value]){applyColors(COLOR_PRESETS[e.target.value]);syncQuickColors();}};
  quick.forEach(([q,t])=>{const a=document.getElementById(q);a.oninput=()=>{setVal(t,a.value);setCheck("s_uiCustom",true);};});
  syncQuickColors();
  P.colorSlots=P.colorSlots||{};
  $("#qolSlotSave",box).onclick=()=>{P.colorSlots[$("#qolSlot",box).value]=captureColors();save();};
  $("#qolSlotLoad",box).onclick=()=>{const m=P.colorSlots[$("#qolSlot",box).value];if(m){applyColors(m);syncQuickColors();}};
}


/* Administrator PIN + close-other-tabs */
async function lpHash(t){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("livepred-admin:"+t));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");}
window.__lpAdminUnlocked=()=>!localStorage.getItem("livepred_admin_pin")||sessionStorage.getItem("livepred_admin_ok")==="1";
async function lpAdminLogin(){
  const has=!!localStorage.getItem("livepred_admin_pin");
  const pin=prompt(has?"Administrator PIN:":"Create administrator PIN (4+ digits):");if(!pin)return false;
  if(!has){if(pin.length<4){alert("PIN too short");return false;}localStorage.setItem("livepred_admin_pin",await lpHash(pin));}
  else if(await lpHash(pin)!==localStorage.getItem("livepred_admin_pin")){alert("Wrong PIN");return false;}
  sessionStorage.setItem("livepred_admin_ok","1");alert("Administrator unlocked for this tab session.");return true;
}
window.__lpCloseOthers=async()=>{
  if(!window.__lpAdminUnlocked()&&!await lpAdminLogin())return;
  const msg={from:window.__lpTabId,t:Date.now()};
  try{new BroadcastChannel("livepred_tabs").postMessage({type:"close",...msg});}catch(e){}
  localStorage.setItem("livepred_close_others",JSON.stringify(msg));
  localStorage.setItem("livepred_tab_lease",JSON.stringify({id:window.__lpTabId,t:Date.now()}));
  const w=document.querySelector("#tabWarn");if(w)w.remove();
  alert("Close request sent to other Livepred tabs. This tab is now leader.");
};
function lpCloseSelf(from){
  if(from===window.__lpTabId||window.__lpDead)return;window.__lpDead=true;
  // Leaving the page is the only sure way to stop its timers, price feed and requests
  location.replace("closed.html");
}
// A sleeping tab can miss the message, so it also checks when it wakes up
const lpBorn=Date.now();
function lpCheckClose(){try{const m=JSON.parse(localStorage.getItem("livepred_close_others")||"null");if(m&&m.t>lpBorn)lpCloseSelf(m.from);}catch(e){}}
document.addEventListener("visibilitychange",lpCheckClose);
window.addEventListener("pageshow",lpCheckClose);
try{const bc=new BroadcastChannel("livepred_tabs");bc.onmessage=e=>{if(e.data&&e.data.type==="close")lpCloseSelf(e.data.from);};}catch(e){}
window.addEventListener("storage",e=>{if(e.key==="livepred_close_others"&&e.newValue){try{lpCloseSelf(JSON.parse(e.newValue).from);}catch(err){}}});
document.addEventListener("click",async e=>{
  const t=e.target.closest&&e.target.closest("button");if(!t)return;
  if((/Configure Kalshi API|Turn kill switch off/.test(t.textContent)||(t.id==="realToggle"&&t.textContent.trim()==="PAPER"))&&!window.__lpAdminUnlocked()){
    e.preventDefault();e.stopImmediatePropagation();if(await lpAdminLogin())t.click();
  }
},true);

document.addEventListener("change",async e=>{
  const t=e.target;if(!t||(t.id!=="s_kdemo"&&t.id!=="kMirror")||!t.checked)return;
  if(window.__lpAdminUnlocked())return;
  t.checked=false;e.stopImmediatePropagation();
  if(await lpAdminLogin()){t.checked=true;t.dispatchEvent(new Event("change",{bubbles:true}));}
},true);
function buildAdmin(){
  const box=document.querySelector("#qolSettings");if(!box||document.querySelector("#lpAdmin"))return;
  const d=document.createElement("div");d.id="lpAdmin";d.className="qol-bar";
  d.innerHTML="<b>Administrator</b><button id='lpAdminBtn'>Admin login / set PIN</button><button id='lpCloseBtn'>Close other tabs</button><button id='lpLockBtn'>Lock admin</button>";
  box.prepend(d);
  d.querySelector("#lpAdminBtn").onclick=lpAdminLogin;
  d.querySelector("#lpCloseBtn").onclick=()=>window.__lpCloseOthers();
  d.querySelector("#lpLockBtn").onclick=()=>{sessionStorage.removeItem("livepred_admin_ok");alert("Administrator locked.");};
}

function tabGuard(){
  const id=window.__lpTabId||Math.random().toString(36).slice(2);window.__lpTabId=id;const key="livepred_tab_lease";
  const beat=()=>{lpCheckClose();if(window.__lpDead)return;try{const cur=JSON.parse(localStorage.getItem(key)||"null");
    if(cur&&cur.id!==id&&Date.now()-cur.t<6000){if(!$("#tabWarn")){const d=document.createElement("div");d.id="tabWarn";d.innerHTML="<span>Another Livepred tab is leader. Auto/Kalshi LIVE are paused here.</span> <button id=\"tabTake\">Take over here</button> <button id=\"tabCloseOthers\">Close other tabs</button>";setTimeout(()=>{const t=$("#tabTake"),c=$("#tabCloseOthers");if(t)t.onclick=()=>{localStorage.setItem(key,JSON.stringify({id,t:Date.now()}));d.remove();};if(c)c.onclick=()=>window.__lpCloseOthers&&window.__lpCloseOthers();},0);document.body.appendChild(d);}return;}
    localStorage.setItem(key,JSON.stringify({id,t:Date.now()}));const warn=$("#tabWarn");if(warn)warn.remove();
  }catch(e){}};
  beat();setInterval(beat,3000);
}
// v66 init-order fix: init() must NOT run here. LP_PRESETS (const) and
// buildSettingsOverhaul are defined AFTER this IIFE; in the Capacitor
// WebView readyState is often not "loading" when qol.js executes, so the
// old immediate init() hit the LP_PRESETS TDZ, threw, and silently killed
// Presets/save/backup (Import settings), Administrator, and Modules &
// colors — exactly the 20:56 device screenshot. Init is invoked at the
// END of this file, and each builder is isolated so one throw can't
// kill the rest.

/* ---------- v73 unified Settings section collapse ----------
   Root cause of "sections all expanded and won't close": app.js
   collapsibleSettings only converted static .set-g headers present at
   its run; qol/updater/help builders prepend plain div sections AFTER
   it, so Quick/Presets/Systems/Updater/Help never became collapsible.
   This converts every top-level settings unit, syncs aria-expanded,
   persists ST.setOpen, fresh defaults mostly closed except Data feeds,
   and provides collapse-all/expand-all. Idempotent, one delegated
   toggle listener, search snapshot/restore untouched. */
function lpSetState(){
  const a=window.__lpAppState||{};
  if(a.ST){a.ST.setOpen=a.ST.setOpen||{};return{ST:a.ST,save:a.saveST||(()=>{})};}
  return null;
}
function lpSetName(d){
  if(d.dataset&&d.dataset.setName)return d.dataset.setName;
  const s=d.querySelector(":scope > summary");
  const nm=s&&s.querySelector(".set-name");
  const raw=(nm?nm.textContent:(s?s.textContent:"")).replace(/\s*·\s*\d+ settings?/g,"").replace(/\d+ settings/g,"").replace(/›/g,"").replace(/^[^A-Za-z]+/,"").trim();
  return raw||d.id||"Section";
}
const LP_SET_ICONS={"Quick settings":"⌕","Data feeds":"📡","Auto trader":"🤖",
  "Risk guardrails":"🛡","Paper fills":"🧾","Signals":"📶",
  "Forecast overhaul & systems":"🔮","Market context (shadow)":"🌐",
  "Whale watch":"🐋","Modules":"🧩","Modules & colors":"🎨","Layout":"▦",
  "Chart overlays":"📈","Chart style":"✏️","Chart colors":"🖍",
  "Theme & UI colors":"🎭","Backdrop & performance":"🖼","Behaviour":"⚙️",
  "Presets, save & backup":"💾","Recorder":"⏺","Historical windows":"🕘",
  "Data":"🗄","Background trader (runs while app is closed)":"🌙",
  "Kalshi Live API (real money)":"💵","App updates & files":"⬆️",
  "Developer — Dev Link (Codespaces)":"⌨️","Help & Guides":"❓",
  "Claude interface":"✦"};
const LP_SET_ORDER=["Quick settings","Data feeds","Auto trader",
  "Risk guardrails","Paper fills","Signals","Forecast overhaul & systems",
  "Market context (shadow)","Whale watch","Modules","Modules & colors",
  "Layout","Chart overlays","Chart style","Chart colors","Theme & UI colors",
  "Backdrop & performance","Behaviour","Presets, save & backup","Recorder",
  "Historical windows","Data","Background trader (runs while app is closed)",
  "Kalshi Live API (real money)","App updates & files","Help & Guides"];
window.__lpSettingsOrder=LP_SET_ORDER;
function lpUnitName(el){
  if(el.id==="qolSettings")return "Quick settings";
  if(el.dataset&&el.dataset.setName)return el.dataset.setName;
  const h=el.querySelector&&el.querySelector(":scope > summary .set-name, :scope > summary, :scope > .set-g");
  return h?h.textContent.replace(/\s*·\s*\d+ settings?/g,"").replace(/^[^A-Za-z]+/,"").trim():"";
}
function lpSetIconPass(){
  const root=$("#settingsCard .set"); if(!root)return;
  root.querySelectorAll("details.set-cat").forEach(d=>{
    const name=lpUnitName(d), icon=LP_SET_ICONS[name];
    const sum=d.querySelector(":scope > summary");
    if(!icon||!sum)return;
    let ico=sum.querySelector(".set-ico");
    if(!ico&&sum.insertBefore){
      ico=document.createElement("span");
      ico.className="set-ico"; ico.setAttribute("aria-hidden","true");
      sum.insertBefore(ico,sum.firstChild);
    }
    if(ico&&ico.textContent!==icon)ico.textContent=icon;
  });
  root.querySelectorAll(":scope > div > .set-g, :scope > .set-g").forEach(h=>{
    const name=h.textContent.replace(/\s*·\s*\d+ settings?/g,"").replace(/^[^A-Za-z]+/,"").trim();
    const icon=LP_SET_ICONS[name];
    if(icon&&h.dataset.lpIcon!==icon){
      h.dataset.lpIcon=icon;
      const chip=h.querySelector(".lp-set-count");
      if(h.firstChild&&h.firstChild.nodeType===3)h.firstChild.textContent=icon+"  "+name;
      else h.insertBefore(document.createTextNode(icon+"  "+name),h.firstChild);
      if(chip)h.appendChild(chip);
    }
  });
}
function lpSettingsOrder(){
  // v75: logical grouping order + icons (user: builder sections sat under
  // Quick settings with no icons). Search stays pinned first.
  const root=$("#settingsCard .set"); if(!root)return;
  lpSetIconPass();
  const rank=el=>{
    const i=LP_SET_ORDER.indexOf(lpUnitName(el));
    return i>=0?i:50;
  };
  const kids=[...root.children];
  const sorted=[...kids].sort((a,b)=>rank(a)-rank(b));
  if(sorted.some((el,i)=>el!==kids[i]))
    sorted.forEach(el=>{if(el.remove)el.remove();root.appendChild(el);});
}
function lpSettingsCollapse(){
  const root=$("#settingsCard .set"); if(!root)return false;
  lpSettingsOrder();
  const st=lpSetState(); const setOpen=st?st.ST.setOpen:{};
  // One-time migration: search bug could persist every section open.
  if(st&&!st.ST.setOpenMigrated){
    const vals=Object.values(setOpen);
    if(vals.length>=10&&vals.every(v=>v===true)){
      Object.keys(setOpen).forEach(k=>setOpen[k]=(k==="Data feeds"));
    }
    st.ST.setOpenMigrated=true; st.save();
  }
  // Convert plain div units with a .set-g header into details.set-cat.
  [...root.children].forEach(unit=>{
    if(unit.tagName==="DETAILS"||unit.id==="qolSettings")return;
    const head=unit.querySelector(":scope > .set-g");
    if(!head)return;
    const d=document.createElement("details");
    d.className="set-cat"+(unit.className?" "+unit.className:"");
    if(unit.id)d.id=unit.id;
    const cleanName=head.textContent.replace(/\s*·\s*\d+ settings?/g,"")
      .replace(/^[^A-Za-z]+/,"").trim();
    d.dataset.setName=cleanName;
    const s=document.createElement("summary");
    s.innerHTML='<span class="set-name"></span><span class="set-chev" aria-hidden="true">›</span>';
    s.querySelector(".set-name").textContent=cleanName;
    d.appendChild(s);
    [...unit.children].forEach(c=>{if(c!==head)d.appendChild(c);});
    unit.replaceWith(d);
  });
  // Nested preset details (Modules & colors) also register.
  const all=[...root.querySelectorAll("details.set-cat")];
  all.forEach(d=>{
    const name=lpSetName(d); d.dataset.setName=name;
    const s=d.querySelector(":scope > summary");
    if(s&&!s.querySelector(".set-chev")){
      const chev=document.createElement("span");
      chev.className="set-chev";chev.setAttribute("aria-hidden","true");
      chev.textContent="›";s.appendChild(chev);
    }
    if(!(name in setOpen))d.open=(name==="Data feeds");
    else if(!d.dataset.lpSetBound)d.open=!!setOpen[name];
    if(s)s.setAttribute("aria-expanded",String(!!d.open));
    d.dataset.lpSetBound="1";
  });
  // Quick settings: header toggles rows, search stays visible.
  const quick=$("#qolSettings");
  if(quick&&!quick.dataset.lpSetBound){
    quick.dataset.lpSetBound="1";
    const head=quick.querySelector(":scope > .set-g");
    if(head){
      head.setAttribute("role","button");head.setAttribute("tabindex","0");
      const apply=()=>{
        const open=setOpen["Quick settings"]!==false;
        head.setAttribute("aria-expanded",String(open));
        [...quick.children].forEach(c=>{
          if(c===head||c.classList.contains("lp-searchbar")||
             c.id==="lpSetSearchInfo"||c.id==="lpAdmin")return;
          c.style.display=open?"":"none";
        });
      };
      const tog=()=>{setOpen["Quick settings"]=setOpen["Quick settings"]===false;
        if(st)st.save();apply();};
      head.addEventListener("click",e=>{
        if(e.target.closest("button,input,select,a,label"))return;tog();});
      head.addEventListener("keydown",e=>{
        if(e.key==="Enter"||e.key===" "){e.preventDefault();tog();}});
      quick._lpApplyCollapse=apply;apply();
    }
    // Collapse-all / expand-all settings buttons.
    const bar=document.createElement("div");bar.className="qol-bar";
    bar.innerHTML='<button type="button" id="lpSetCollapseAll">Collapse all settings</button>'+
      '<button type="button" id="lpSetExpandAll">Expand all settings</button>';
    const info=$("#lpSetSearchInfo",quick);
    if(info)info.after(bar);else quick.appendChild(bar);
    const setAll=open=>{
      root.querySelectorAll("details.set-cat").forEach(d=>{
        d.open=open;setOpen[lpSetName(d)]=open;
        const s=d.querySelector(":scope > summary");
        if(s)s.setAttribute("aria-expanded",String(open));
      });
      setOpen["Quick settings"]=open;
      if(st){st.ST.setOpenMigrated=true;st.save();}
      if(quick._lpApplyCollapse)quick._lpApplyCollapse();
    };
    bar.querySelector("#lpSetCollapseAll").onclick=()=>setAll(false);
    bar.querySelector("#lpSetExpandAll").onclick=()=>setAll(true);
  }
  lpSettingsOrder(); // v75: order/icons after builder divs became sections
  if(!window.__lpSetToggleDelegated){
    window.__lpSetToggleDelegated=1;
    document.addEventListener("toggle",e=>{
      const d=e.target;
      if(!d||d.tagName!=="DETAILS"||!d.classList.contains("set-cat"))return;
      if(!d.closest||!d.closest("#settingsCard"))return;
      const s=d.querySelector(":scope > summary");
      if(s)s.setAttribute("aria-expanded",String(!!d.open));
      if(window.__lpSetSearching)return;
      const st2=lpSetState(); if(!st2)return;
      st2.ST.setOpen[lpSetName(d)]=!!d.open; st2.save();
    },true);
  }
  return true;
}
window.__lpSettingsCollapse=lpSettingsCollapse;
window.__lpSettingsCollapseSync=()=>{
  $$("#settingsCard details.set-cat").forEach(d=>{
    const s=d.querySelector(":scope > summary");
    if(s)s.setAttribute("aria-expanded",String(!!d.open));
  });
};

function init(){
  const builders=[["tabGuard",tabGuard],["buildDock",buildDock],
    ["buildSettingsQoL",buildSettingsQoL],
    ["buildSettingsOverhaul",()=>window.buildSettingsOverhaul&&window.buildSettingsOverhaul()],
    ["buildAdmin",buildAdmin],["buildPresetsColors",buildPresetsColors],
    ["buildMedia",buildMedia],["applyFit",applyFit],["lpGuiTextPass",lpGuiTextPass],
    ["lpSettingsCollapse",lpSettingsCollapse]];
  window.__lpQolInitErrors=window.__lpQolInitErrors||[];
  for(const [name,fn] of builders){
    try{fn();}catch(e){
      window.__lpQolInitErrors.push(name+": "+((e&&e.message)||e));
      try{console.warn("[livepred qol]",name,e);}catch(_){}
    }
  }
}
window.__lpQolInit=init;
// v73 fresh-state retry: builders/sections must appear even if app state
// or DOM was not ready on first pass (updater/importer/help missing).
window.__lpQolRetry=()=>{
  let tries=0;
  const iv=setInterval(()=>{
    tries++;
    const missing=!document.querySelector("#qolSettings")||
      !document.querySelector("#lpImportSet")||
      !document.querySelector("#lpUpdBox")||
      !document.querySelector("#lpHelpBox");
    if(missing&&tries<=60){try{init();}catch(e){}}
    try{lpSettingsCollapse();}catch(e){}
    if(!missing||tries>60)clearInterval(iv);
  },500);
};
})();


/* v72 root-cause fix: builders below used bare $/ST/saveST expecting
   app.js top-level lexical globals. On the tablet (Capacitor WebView)
   those did not resolve ("$ is not defined" x3, importSettings missing),
   and the synthetic DOM test masked it by pre-defining const $. This
   section is now self-contained: own $/$$ helpers, app state via the
   explicit window.__lpAppState bridge app.js publishes. */
(function(){
"use strict";
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const __app=()=>window.__lpAppState||{};
const ST=new Proxy({},{get:(_,k)=>{const a=__app();return a.ST?a.ST[k]:undefined;},
  set:(_,k,v)=>{const a=__app();if(a.ST)a.ST[k]=v;return true;},
  has:(_,k)=>{const a=__app();return !!(a.ST&&k in a.ST);}});
const saveST=()=>{const a=__app();if(a.saveST)a.saveST();};
const nowS=()=>Date.now()/1000;
const autoJournalWrite=(m)=>{const a=__app();if(a.autoJournalWrite)a.autoJournalWrite(m);};
Object.defineProperty(window,"__lpQolST",{get:()=>__app().ST||null});
/* ---------- Settings overhaul: presets, validate+save, import/export ---------- */
const LP_PRESETS={
 conservative:{label:"Conservative (safe default)",set:{autoMode:"signal",minEdge:6,autoMinPw:58,autoMax:2,maxOpenPos:2,activeTradeLimitOn:true,tradeCooldownOn:true,autoCooldown:60,autoMinLeft:120,autoDip:1,autoSL:8,autoTP:8,autoTrail:5,autoTrailSteps:2,dailyLossOn:true,dailyLossLimit:25,lossStreakN:2,lossStreakMin:20,kalshiMode:"optional"}},
 balanced:{label:"Balanced",set:{autoMode:"signal",minEdge:4,autoMinPw:55,autoMax:3,maxOpenPos:3,activeTradeLimitOn:true,tradeCooldownOn:true,autoCooldown:45,autoMinLeft:90,autoDip:1,autoSL:8,autoTP:8,autoTrail:5,autoTrailSteps:3,dailyLossOn:true,dailyLossLimit:40,lossStreakN:2,lossStreakMin:15,kalshiMode:"optional"}},
 aggressive:{label:"Aggressive",set:{autoMode:"signal",minEdge:3,autoMinPw:52,autoMax:6,maxOpenPos:6,activeTradeLimitOn:true,tradeCooldownOn:true,autoCooldown:20,autoMinLeft:60,autoDip:0,autoSL:10,autoTP:12,autoTrail:6,autoTrailSteps:3,dailyLossOn:true,dailyLossLimit:75,lossStreakN:3,lossStreakMin:10,kalshiMode:"optional"}},
 small8:{label:"Small balance ($8)",set:{autoMode:"signal",minEdge:5,autoMinPw:58,autoMax:1,maxOpenPos:1,activeTradeLimitOn:true,tradeCooldownOn:true,autoCooldown:60,autoMinLeft:120,autoDip:1,autoStakePct:12,autoSL:10,autoTP:10,autoTrail:6,autoTrailSteps:2,dailyLossOn:true,dailyLossLimit:2,lossStreakN:2,lossStreakMin:30,kalshiMode:"optional"}},
 scalp:{label:"Scalper (quick exits)",set:{autoMode:"signal",minEdge:3.5,autoMinPw:54,autoMax:6,maxOpenPos:4,autoCooldown:15,autoMinLeft:90,autoSL:5,autoTP:5,autoTrail:3,autoTrailSteps:3,dailyLossOn:true,dailyLossLimit:40}},
 hold:{label:"Hold to settlement",set:{autoMode:"signal",minEdge:5,autoMinPw:57,autoMax:2,maxOpenPos:2,autoCooldown:60,autoMinLeft:180,autoSL:0,autoTP:0,autoTrail:0,dailyLossOn:true,dailyLossLimit:30}},
 forecast:{label:"Forecast-focused",set:{showForecaster:true,showWrongCandles:true,learnCandles:true,wcThreshold:0.03,useHist:true,useCalib:true,aiBlendPath:true,patBlend:true,ghost:true}},
 minimal:{label:"Minimal / clean screen",set:{showCalls:true,showTell:false,showBoard:false,showWhale:false,showCoach:false,showAI:false,compactMod:true}},
};
function lpValidateSettings(){
  const issues=[],fixes=[];const num=(k,lo,hi)=>{const v=+ST[k];if(!isFinite(v)){issues.push(k+" is not a number");return;}
    if(v<lo||v>hi){ST[k]=Math.min(hi,Math.max(lo,v));fixes.push(k+" clamped to "+ST[k]);}};
  num("minEdge",0,25);num("autoMax",1,12);num("autoCooldown",0,600);num("autoMinLeft",0,840);num("autoMinPw",0,95);
  num("autoStakePct",0,50);num("autoSL",0,90);num("autoTP",0,90);num("autoTrail",0,90);num("dailyLossLimit",0,100000);
  num("maxOpenPos",0,50);num("lossStreakN",0,20);num("lossStreakMin",0,1440);num("wcThreshold",0.005,0.5);num("startBal",1,1000000);
  if(ST.autoMode==="free")issues.push("Free-fire mode is ON — it bets with no entry conditions. Paper-test only.");
  if(ST.minEdge<2&&ST.autoMode!=="free")issues.push("Min edge under 2¢ — fees will likely eat the edge.");
  if(ST.autoMinPw>0&&ST.autoMinPw<50)issues.push("Min win chance under 50% — bot can buy likely losers.");
  if(ST.activeTradeLimitOn&&ST.maxOpenPos>0&&ST.autoMax>ST.maxOpenPos)issues.push("Auto bets/window ("+ST.autoMax+") exceeds max open ("+ST.maxOpenPos+") — open cap wins.");
  if(!ST.dailyLossOn)issues.push("Daily loss limit is OFF — no automatic stop on a bad day.");
  if(ST.autoStakePct>20)issues.push("Stake "+ST.autoStakePct+"% of balance per bet is very aggressive.");
  if(ST.kalshiMode==="required")issues.push("Kalshi feed = Required — buys pause whenever Kalshi/Cloudflare is down (like the 429 limit). Optional is safer.");
  ST.quoteProxyMode=window.__lpProxyModeInfer?window.__lpProxyModeInfer(ST.quoteProxyMode,ST.quoteProxyUrl):(ST.quoteProxyMode||"off");
  ["quoteProxyUrl","quoteProxyUrlSupabase","quoteProxyUrlHome"].forEach(k=>{
    if(ST[k]&&!(window.__lpQuoteProxy&&window.__lpQuoteProxy.valid(ST[k]))){ST[k]="";fixes.push("invalid "+k+" cleared (must be public HTTPS)");}
  });
  if(ST.quoteProxyMode==="supabase"&&ST.quoteProxyUrlSupabase)ST.quoteProxyUrl=ST.quoteProxyUrlSupabase;
  if(ST.quoteProxyMode==="home"&&ST.quoteProxyUrlHome)ST.quoteProxyUrl=ST.quoteProxyUrlHome;
  if(ST.quoteProxyMode==="off")ST.quoteProxyUrl="";
  if(ST.autoSL>0&&ST.autoTP>0&&ST.autoSL>ST.autoTP*2)issues.push("Stop-loss much bigger than take-profit — risk/reward is upside down.");
  if(window.__lpQuotaUntil&&Date.now()<window.__lpQuotaUntil)issues.push("Cloudflare limit active — Worker features paused, local-only mode until retry succeeds.");
  return{issues,fixes};
}
window.__lpValidateSettings=lpValidateSettings;
function buildSettingsOverhaul(){
  const card=$("#settingsCard .set");if(!card||$("#lpSetOverhaul"))return;
  const box=document.createElement("div");box.id="lpSetOverhaul";
  box.innerHTML=`<div class="set-g">Presets, save &amp; backup</div>
  <label class="srow"><span>Preset<small>Applies trading/forecast values, then check + save below. Auto trader stays as-is.</small></span>
  <select id="lpPresetSel"><option value="">Choose preset…</option>${Object.entries(LP_PRESETS).map(([k,v])=>`<option value="${k}">${v.label}</option>`).join("")}</select></label>
  <div class="qol-bar"><button type="button" id="lpSaveCheck">✓ Check &amp; save settings</button>
  <button type="button" id="lpExportSet">Export settings</button>
  <label class="btn-sec" style="cursor:pointer">Import settings<input type="file" accept=".json,application/json" hidden id="lpImportSet"></label></div>
  <div id="lpSetReport" class="tiny" style="white-space:pre-line;margin-top:6px"></div>`;
  card.prepend(box);
  const report=(issues,fixes,head)=>{const el=$("#lpSetReport");
    el.textContent=head+(fixes.length?"\nFixed: "+fixes.join("; "):"")+(issues.length?"\n⚠ "+issues.join("\n⚠ "):"\nNo hiccups found.");};
  $("#lpPresetSel").onchange=e=>{const p=LP_PRESETS[e.target.value];if(!p)return;
    Object.assign(ST,p.set);const r=lpValidateSettings();saveST();
    try{if(typeof autoJournalWrite==="function")autoJournalWrite("preset applied: "+p.label);}catch(e){}
    report(r.issues,r.fixes,"Preset applied: "+p.label+" — saved. Reloading to refresh controls…");
    setTimeout(()=>location.reload(),900);};
  $("#lpSaveCheck").onclick=()=>{const r=lpValidateSettings();saveST();
    report(r.issues,r.fixes,"Settings checked & saved ✓");};
  $("#lpExportSet").onclick=()=>{const clean={...ST};delete clean.bgUrl;
    const blob=new Blob([JSON.stringify({app:"Livepred",kind:"settings",exportedAt:new Date().toISOString(),settings:clean},null,2)],{type:"application/json"});
    const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="livepred-settings.json";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);};
  $("#lpImportSet").onchange=async e=>{const f=e.target.files[0];e.target.value="";if(!f)return;
    try{const j=JSON.parse(await f.text());
      const kind=window.__lpClassifyImport?window.__lpClassifyImport(j):"invalid";
      if(kind==="workspace"){$("#lpSetReport").textContent="That's a workspace/wallet backup, not a settings file — nothing changed here. Import it in Account → Import JSON Backup (it restores wallets + settings).";return;}
      if(kind!=="settings"){$("#lpSetReport").textContent="That file isn't a Livepred settings file. Expected livepred-all-settings.json (kind: settings) here, or a workspace backup in Account → Import JSON Backup. Nothing changed.";return;}
      const res=window.__lpImportSettingsObject(j);
      if(!res.ok)throw new Error(res.error);
      const r=res.report||{issues:[],fixes:[]};
      report(r.issues,r.fixes,"Imported "+res.n+" settings — saved · wallets untouched · mirror "+(res.mirror?"ON (check!)":"OFF")+" · auto "+(res.auto?"ON":"OFF")+". Reloading…");
      setTimeout(()=>location.reload(),900);
    }catch(err){$("#lpSetReport").textContent="Import failed: "+err.message+" Nothing changed.";}};
}

/* ---------- All-systems pack: settings, backtest, journal tiles, budget, settle avg, alerts ---------- */
/* Request budget meter lives in app.js's fetch wrapper: it counts only requests
   actually sent to the Worker (locally-blocked synthetic 429s don't count) and
   exposes __lpReqToday/__lpReqSession/__lpReqPerDayEst. */
function lpSystemsSettings(){
  const card=$("#settingsCard .set");if(!card||$("#lpSystems"))return;
  const box=document.createElement("div");box.id="lpSystems";
  const tog=(k,label,sub)=>`<label class="srow"><span>${label}<small>${sub}</small></span><input type="checkbox" class="sw" data-lpset="${k}" ${ST[k]?"checked":""}></label>`;
  const num=(k,label,sub,step)=>`<label class="srow"><span>${label}<small>${sub}</small></span><input type="number" step="${step||1}" data-lpnum="${k}" value="${ST[k]}" style="width:90px"></label>`;
  box.innerHTML=`<div class="set-g">Forecast overhaul &amp; systems</div>
  ${tog("fcTrustGate","Forecast trust gate","Shrink forecast toward model when combined trust (direction + path error + wrong candles) is weak")}
  ${num("fcTrustMin","Trust threshold %","Below this combined trust, forecast is distrusted")}
  ${tog("fcEnsemble","Forecast ensemble","Blend bootstrap with flat/no-change by trust; cap end move at 2.5σ")}
  ${tog("leaderPoll","Leader-only Kalshi polling","Only leader tab polls Worker; other tabs use model quotes")}
  ${tog("reqBudgetOn","Request budget meter","Count Worker /api calls today (Plugins tile)")}
  ${tog("settleAvg","Settlement-average tracker","Show running 60s average in final minute (Kalshi settlement)")}
  ${tog("alertsOn","Price alerts","Browser notifications (needs permission)")}
  ${tog("alertStrike","Alert: strike cross","Notify when price crosses strike")}
  ${tog("alertFlip","Alert: forecast flip","Notify when forecast direction flips")}
  ${num("backtestStake","Backtest stake $","Stake per simulated bet in Journal backtest")}
  <div class="qol-bar"><button type="button" id="lpNotifBtn">Enable notifications</button></div>`;
  card.prepend(box);
  box.querySelectorAll("[data-lpset]").forEach(el=>el.onchange=()=>{ST[el.dataset.lpset]=el.checked;saveST();});
  box.querySelectorAll("[data-lpnum]").forEach(el=>el.onchange=()=>{ST[el.dataset.lpnum]=+el.value;saveST();});
  const nb=$("#lpNotifBtn");if(nb)nb.onclick=()=>{if(window.Notification)Notification.requestPermission();};
}
function lpBacktest(){
  const host=$("#view-journal");if(!host||$("#lpBacktest"))return;
  const card=document.createElement("div");card.className="card";card.id="lpBacktest";
  card.innerHTML=`<div class="sec-h"><div><div class="sec-t">Backtest &amp; analytics</div><div class="sec-s">Replayed on your saved windows, locally. Simplified: minute-5 momentum entry at model price, fees included.</div></div></div>
  <div class="qol-bar"><button type="button" id="lpBtRun">Run backtest (all presets)</button></div>
  <div id="lpBtOut" class="tiny" style="white-space:pre-line;margin-top:6px"></div><div id="lpJournalTiles"></div>`;
  host.prepend(card);
  $("#lpBtRun").onclick=()=>{
    const rows=((__app().WH2&&__app().WH2.rows)||[]).filter(w=>Array.isArray(w.path)&&w.path.filter(v=>v!=null).length>=12&&w.strike>0&&w.end>0);
    const stake=+ST.backtestStake||10, out=[];
    for(const [name,p] of Object.entries(LP_PRESETS)){
      const minEdge=(p.set.minEdge||4)/100, minPw=(p.set.autoMinPw||55)/100;
      let n=0,wins=0,pnl=0,peak=0,dd=0,bal=0;
      for(const w of rows){const p5=w.path[5];if(p5==null)continue;
        const move=(p5-w.strike)/w.strike, pw=Math.min(0.92,Math.max(0.08,0.5+move*220));
        const side=pw>=0.5?1:0, prob=side?pw:1-pw, price=Math.min(0.95,Math.max(0.05,prob-0.02));
        if(prob<minPw||prob-price<minEdge)continue;
        const contracts=Math.max(1,Math.floor(stake/price)), cost=contracts*price, fee=contracts*0.07*price*(1-price);
        const win=(w.end>=w.strike?1:0)===side; n++; if(win)wins++;
        pnl+=win?contracts-cost-fee:-cost-fee; bal=pnl; peak=Math.max(peak,bal); dd=Math.min(dd,bal-peak);}
      out.push(`${p.label}: ${n} bets · ${n?Math.round(wins/n*100):0}% win · P&L $${pnl.toFixed(2)} · max drawdown $${dd.toFixed(2)}`);
    }
    $("#lpBtOut").textContent=rows.length?("Backtest replay (separate from Journal above): "+rows.length+" saved windows with paths\n"+out.join("\n")):"Backtest: no saved windows with price paths yet — sync/import windows first. Journal tiles below still match your trades.";
    lpJournalTiles();
  };
  lpJournalTiles();
  if(!window.__lpJournalTimer)window.__lpJournalTimer=setInterval(()=>{try{lpJournalTiles();}catch(e){}},5000);
}
function lpJournalTiles(){
  const host=$("#lpJournalTiles");if(!host)return;
  let trades=[];try{const W=JSON.parse(localStorage.getItem("btc15_wallets_v1")||"{}");
    Object.values(W).forEach(w=>{if(w&&Array.isArray(w.trades))trades=trades.concat(w.trades);});}catch(e){}
  const closed=trades.filter(t=>t&&t.status!=="open"&&(t.pnl!=null||t.profit!=null||["won","lost","sold"].includes(t.status)));
  const pnl=t=>+(t.pnl??t.profit??0);
  const agg=list=>({n:list.length,w:list.filter(t=>pnl(t)>0).length,p:list.reduce((s,t)=>s+pnl(t),0)});
  const all=agg(closed),up=agg(closed.filter(t=>/up|yes/i.test(t.side||""))),dn=agg(closed.filter(t=>/down|no/i.test(t.side||"")));
  const auto=agg(closed.filter(t=>t.auto)),man=agg(closed.filter(t=>!t.auto));
  const tile=(l,a)=>`<div class="fc-tile"><div class="fc-lab">${l}</div><div class="fc-val">${a.n?Math.round(a.w/a.n*100)+"%":"—"}</div><div class="fc-sub">${a.n} trades · $${a.p.toFixed(2)}</div></div>`;
  host.innerHTML=`<div class="fc-grid">${tile("All closed",all)}${tile("UP bets",up)}${tile("DOWN bets",dn)}${tile("Auto",auto)}${tile("Manual",man)}
  <div class="fc-tile"><div class="fc-lab">Worker sends today (actual)</div><div class="fc-val">${window.__lpReqToday?window.__lpReqToday():0}</div><div class="fc-sub">${(()=>{const est=window.__lpReqPerDayEst?window.__lpReqPerDayEst():null;const qp=window.__lpQuoteProxy;const active=!!(qp&&ST.quoteProxyMode!=="off"&&qp.valid(ST.quoteProxyUrl)&&qp.route().mode==="proxy");const b=qp&&est!=null?qp.budget(est,active):null;let t="this device today";if(b)t+=" · ~"+b.cf.toLocaleString()+"/day Cloudflare at this rate · "+(active?"without proxy ~"+b.alt.toLocaleString()+"/day (quotes ~5.7k/day moved off Worker, proxy calls today "+qp.today()+")":"with quote proxy ~"+b.alt.toLocaleString()+"/day (quotes ~5.7k/day would move off Worker)");return t+" · direct Kalshi quotes excluded · limit 100k/day";})()}</div></div></div>`;
}
function lpSettleAlerts(){
  if(window.__lpSettleInit)return;window.__lpSettleInit=1;
  const samples=[];let lastSide=null,lastFc=null;
  setInterval(()=>{try{
    const S=__app().S; if(!S||!S.price)return;
    samples.push({t:Date.now(),p:S.price});while(samples.length&&Date.now()-samples[0].t>60000)samples.shift();
    const avg=samples.reduce((s,x)=>s+x.p,0)/Math.max(samples.length,1);
    let el=$("#lpSettleAvg");
    if(ST.settleAvg!==false&&S.close&&S.close-nowS()<90){
      if(!el){el=document.createElement("div");el.id="lpSettleAvg";el.className="tiny";
        const host=$("#predictionStatus");if(host)host.after(el);}
      el.textContent="Settlement 60s average: $"+avg.toLocaleString(undefined,{maximumFractionDigits:2})+" vs strike $"+(S.strike||0).toLocaleString(undefined,{maximumFractionDigits:2})+" — "+(avg>=(S.strike||0)?"UP":"DOWN")+" settling";
    }else if(el)el.textContent="";
    if(ST.alertsOn&&window.Notification&&Notification.permission==="granted"){
      const side=S.strike?(S.price>=S.strike?"UP":"DOWN"):null;
      if(ST.alertStrike&&lastSide&&side&&side!==lastSide)new Notification("Livepred: strike cross",{body:"Price crossed strike — now "+side});
      if(side)lastSide=side;
      const PRED=__app().PRED?__app().PRED():null; const fc=(PRED&&PRED.candles&&PRED.candles[14])?(PRED.candles[14].c>=PRED.anchor?"UP":"DOWN"):null;
      if(ST.alertFlip&&lastFc&&fc&&fc!==lastFc)new Notification("Livepred: forecast flip",{body:"Forecast now "+fc});
      if(fc)lastFc=fc;
    }
  }catch(e){}},2000);
}
const __lpInitSystems=()=>{ // v68: isolate each builder (init-order bug class)
  window.__lpQolInitErrors=window.__lpQolInitErrors||[];
  [["lpSystemsSettings",lpSystemsSettings],["lpBacktest",lpBacktest],
   ["lpSettleAlerts",lpSettleAlerts],
   ["lpGuiTextPass",()=>window.__lpGuiTextPass&&window.__lpGuiTextPass()]].forEach(([name,fn])=>{
    try{fn();}catch(e){window.__lpQolInitErrors.push(name+": "+((e&&e.message)||e));}
  });};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",__lpInitSystems);else __lpInitSystems();

/* v66: run QoL init only after every definition above has evaluated
   (LP_PRESETS const included), regardless of readyState. */
window.buildSettingsOverhaul = buildSettingsOverhaul;
const __lpQolBoot=()=>{if(window.__lpQolInit)window.__lpQolInit();
  if(window.__lpQolRetry)window.__lpQolRetry();};
if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", __lpQolBoot);
else __lpQolBoot();
})();
