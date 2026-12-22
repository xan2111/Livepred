/* Livepred QoL layer: fit-all modules, settings search/presets, media plugins.
   Independent of app.js state; prefs in localStorage livepred_qol_v1. */
(function(){
"use strict";
const KEY="livepred_qol_v1";
let P={fit:true,collapsed:{},media:{},reduceMotion:false,largeText:false,aspect:"auto"};
try{Object.assign(P,JSON.parse(localStorage.getItem(KEY)||"{}"));}catch(e){}
const save=()=>{try{localStorage.setItem(KEY,JSON.stringify(P));}catch(e){}};
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const esc=s=>String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

/* ---------- Modules: fit all on screen ---------- */
const MODULES=[["callCard","Call"],["tellCard","Teller"],["coachCard","Coach"],["aiCard","AI"],["autoCard","Auto"],["forecasterCard","Forecast"],["patCard","Patterns"],["boardCard","Board"],["whaleCard","Whales"],["settingsCard","Settings"]];
function applyFit(){
  document.body.classList.toggle("fit-mods",!!P.fit);
  document.body.classList.toggle("qol-reduce-motion",!!P.reduceMotion);
  document.body.classList.toggle("qol-large-text",!!P.largeText);
  document.body.dataset.aspect=P.aspect||"auto";
  MODULES.forEach(([id])=>{const el=document.getElementById(id);if(el)el.classList.toggle("qol-collapsed",!!P.collapsed[id]);});
  const b=$("#qolFitBtn"); if(b){b.textContent=P.fit?"Fit: ON":"Fit: OFF";b.classList.toggle("on",!!P.fit);}
}
function buildDock(){
  const side=$("#sidePanel"); if(!side||$("#modDock"))return;
  const dock=document.createElement("div");dock.id="modDock";
  dock.innerHTML='<button id="qolFitBtn" type="button"></button><select id="qolAspect" aria-label="Screen aspect preset"><option value="auto">Auto screen</option><option value="phone">Phone</option><option value="tablet">Tablet</option><option value="16-9">16:9</option><option value="4-3">4:3</option><option value="ultrawide">Ultrawide</option><option value="chart-focus">Chart focus</option><option value="modules-focus">Modules focus</option></select><button id="qolExpand" type="button">Expand all</button><button id="qolCollapse" type="button">Collapse all</button>'+
    MODULES.map(([id,label])=>`<button type="button" data-mod="${id}">${label}</button>`).join("");
  side.prepend(dock);
  $("#qolFitBtn").onclick=()=>{P.fit=!P.fit;save();applyFit();};
  const asp=$("#qolAspect");asp.value=P.aspect||"auto";asp.onchange=()=>{P.aspect=asp.value;save();applyFit();window.dispatchEvent(new Event("resize"));};
  $("#qolExpand").onclick=()=>{P.collapsed={};save();applyFit();};
  $("#qolCollapse").onclick=()=>{MODULES.forEach(([id])=>P.collapsed[id]=true);save();applyFit();};
  $$("[data-mod]",dock).forEach(btn=>btn.onclick=()=>{
    const id=btn.dataset.mod, el=document.getElementById(id); if(!el)return;
    P.collapsed[id]=!P.collapsed[id]; save(); applyFit();
    if(!P.collapsed[id]) el.scrollIntoView({block:"nearest",behavior:P.reduceMotion?"auto":"smooth"});
    if(id==="settingsCard"&&!P.collapsed[id]) el.open=true;
  });
  // Tap a module header to fold/unfold it
  MODULES.forEach(([id])=>{const el=document.getElementById(id);if(!el)return;
    const head=el.querySelector(".sec-h")||el.querySelector("summary"); if(!head)return;
    head.title="Tap to fold / unfold";
    head.addEventListener("click",e=>{
      if(e.target.closest("button,input,select,a,label"))return;
      if(id==="settingsCard")return; // native details toggle
      P.collapsed[id]=!P.collapsed[id];save();applyFit();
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
  <div class="qol-bar"><input type="search" id="qolSearch" placeholder="Search settings… e.g. cooldown, forecast, whale" aria-label="Search settings">
  <button type="button" id="qolClear">Clear</button></div>
  <div class="qol-bar"><span class="tiny">Presets:</span>
  <button type="button" data-preset="conservative">Conservative</button>
  <button type="button" data-preset="balanced">Balanced</button>
  <button type="button" data-preset="strict">Strict forecast</button></div>
  <label class="srow"><span>Fit all modules on screen<small>2-column compact modules, tap headers to fold</small></span><input type="checkbox" class="sw" id="qolFitToggle"></label>
  <label class="srow"><span>Reduce motion<small>Turn off animations</small></span><input type="checkbox" class="sw" id="qolMotion"></label>
  <label class="srow"><span>Larger text<small>Easier reading on phone</small></span><input type="checkbox" class="sw" id="qolLarge"></label>
  <div class="qol-bar"><button type="button" id="qolTop">Back to top</button><button type="button" id="qolCopyDiag">Copy quick status</button></div>`;
  card.prepend(bar);
  const fit=$("#qolFitToggle");fit.checked=!!P.fit;fit.onchange=()=>{P.fit=fit.checked;save();applyFit();};
  const mo=$("#qolMotion");mo.checked=!!P.reduceMotion;mo.onchange=()=>{P.reduceMotion=mo.checked;save();applyFit();};
  const lg=$("#qolLarge");lg.checked=!!P.largeText;lg.onchange=()=>{P.largeText=lg.checked;save();applyFit();};
  $$("[data-preset]",bar).forEach(b=>b.onclick=()=>{PRESETS[b.dataset.preset]();b.textContent="Applied ✓";setTimeout(()=>b.textContent=b.dataset.preset[0].toUpperCase()+b.dataset.preset.slice(1),1200);});
  $("#qolTop").onclick=()=>window.scrollTo({top:0,behavior:P.reduceMotion?"auto":"smooth"});
  $("#qolCopyDiag").onclick=async()=>{
    const txt="Livepred "+new Date().toLocaleString()+"\n"+($("#fcSub")?.textContent||"")+"\n"+($("#autoSub")?.textContent||"");
    try{await navigator.clipboard.writeText(txt);}catch(e){}
  };
  const search=$("#qolSearch");
  const filter=()=>{
    const q=search.value.trim().toLowerCase();
    $$("#settingsCard .srow, #settingsCard .set-g, #settingsCard .set-sub, #settingsCard details.set-cat").forEach(el=>{
      if(el.closest("#qolSettings"))return;
      el.classList.toggle("qol-hide",!!q&&!el.textContent.toLowerCase().includes(q));
    });
    if(q)$$("#settingsCard details.set-cat").forEach(d=>{if(!d.classList.contains("qol-hide"))d.open=true;});
  };
  search.addEventListener("input",filter);
  $("#qolClear").onclick=()=>{search.value="";filter();search.focus();};
}

/* ---------- Media plugins: SoundCloud / Spotify / YouTube ---------- */
function embedUrl(kind,url){
  try{
    const u=new URL(url.trim());
    if(kind==="soundcloud"&&/(^|\.)soundcloud\.com$/.test(u.hostname))
      return "https://w.soundcloud.com/player/?url="+encodeURIComponent(u.href)+"&color=%230052ff&auto_play=false&hide_related=true&show_comments=false";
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
      <div class="qol-bar"><button type="button" data-load>Load player</button><button type="button" data-clear>Clear</button></div>
      <div data-slot></div>
    </div>`).join("")+"</div>";
  view.appendChild(card);
  $$(".media-plugin",card).forEach(box=>{
    const kind=box.dataset.kind,input=$("input",box),slot=$("[data-slot]",box),state=$("[data-state]",box);
    $("[data-load]",box).onclick=()=>{
      const src=embedUrl(kind,input.value);
      if(!src){state.textContent="That link doesn't look like a "+kind+" link";return;}
      P.media[kind]=input.value.trim();save();
      slot.innerHTML=`<iframe title="${kind} player" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen class="${kind==="spotify"?"tall":""}" src="${esc(src)}"></iframe>`;
      state.textContent="Loaded";
    };
    $("[data-clear]",box).onclick=()=>{input.value="";slot.innerHTML="";delete P.media[kind];save();state.textContent="Not loaded";};
  });
}


/* ---------- Module presets + color customization ---------- */
const SHOW_ID={callCard:"s_calls",tellCard:"s_tell",coachCard:"s_showCoach",aiCard:"s_showAI",autoCard:"s_showAuto",forecasterCard:"s_showForecaster",patCard:"s_pat",boardCard:"s_board",whaleCard:"s_wcard"};
const LAYOUTS={
 "All modules":MODULES.map(m=>m[0]),
 "Trading focus":["callCard","tellCard","autoCard","forecasterCard","whaleCard"],
 "Forecast focus":["forecasterCard","callCard","patCard","boardCard"],
 "Auto watch":["autoCard","callCard","tellCard","whaleCard"],
 "Patterns":["patCard","boardCard","callCard","forecasterCard"],
 "Minimal":["callCard","forecasterCard"]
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
  box.innerHTML=`<div class="set-g">Module layout presets</div>
  <div class="qol-bar">${Object.keys(LAYOUTS).map(n=>`<button type="button" data-layout="${n}">${n}</button>`).join("")}</div>
  <div class="set-sub">Per-module presets</div>`+
  MODULES.filter(([id])=>SHOW_ID[id]).map(([id,label])=>`<div class="qol-bar" style="margin:4px 0"><span class="tiny" style="min-width:74px">${label}</span>
    <button type="button" data-modpreset="show" data-id="${id}">Show</button>
    <button type="button" data-modpreset="hide" data-id="${id}">Hide</button>
    <button type="button" data-modpreset="expand" data-id="${id}">Expand</button>
    <button type="button" data-modpreset="collapse" data-id="${id}">Collapse</button>
    <button type="button" data-modpreset="solo" data-id="${id}">Solo</button></div>`).join("")+
  `<div class="set-g">Color customization</div>
  <div class="qol-bar">${Object.keys(COLOR_PRESETS).map(n=>`<button type="button" data-colorpreset="${n}">${n}</button>`).join("")}</div>
  <label class="srow"><span>Accent<small>Buttons, highlights, dock</small></span><input type="color" id="qolAccent"></label>
  <label class="srow"><span>UP color</span><input type="color" id="qolUp"></label>
  <label class="srow"><span>DOWN color</span><input type="color" id="qolDn"></label>
  <label class="srow"><span>Background</span><input type="color" id="qolBg"></label>
  <label class="srow"><span>Card surface</span><input type="color" id="qolCard"></label>
  <div class="qol-bar"><span class="tiny">My color slots:</span>
  ${[1,2,3].map(i=>`<button type="button" data-save-slot="${i}">Save ${i}</button><button type="button" data-load-slot="${i}">Load ${i}</button>`).join("")}
  <button type="button" id="qolRandomColors">Random colors</button></div>`;
  anchor.after(box);
  $$("[data-layout]",box).forEach(b=>b.onclick=()=>applyLayout(b.dataset.layout));
  $$("[data-modpreset]",box).forEach(b=>b.onclick=()=>{
    const id=b.dataset.id,act=b.dataset.modpreset;
    if(act==="solo"){MODULES.forEach(([mid])=>{if(SHOW_ID[mid])setCheck(SHOW_ID[mid],mid===id);P.collapsed[mid]=mid!==id;});}
    if(act==="show")setCheck(SHOW_ID[id],true);
    if(act==="hide")setCheck(SHOW_ID[id],false);
    if(act==="expand"){setCheck(SHOW_ID[id],true);P.collapsed[id]=false;}
    if(act==="collapse")P.collapsed[id]=true;
    save();applyFit();
  });
  $$("[data-colorpreset]",box).forEach(b=>b.onclick=()=>{applyColors(COLOR_PRESETS[b.dataset.colorpreset]);syncQuickColors();});
  const quick=[["qolAccent","s_accent"],["qolUp","s_upcolor"],["qolDn","s_dncolor"],["qolBg","s_c_bg"],["qolCard","s_c_card"]];
  function syncQuickColors(){quick.forEach(([q,t])=>{const a=document.getElementById(q),b=document.getElementById(t);if(a&&b)a.value=b.value;});}
  quick.forEach(([q,t])=>{const a=document.getElementById(q);a.oninput=()=>{setVal(t,a.value);setCheck("s_uiCustom",true);};});
  syncQuickColors();
  P.colorSlots=P.colorSlots||{};
  $$("[data-save-slot]",box).forEach(b=>b.onclick=()=>{P.colorSlots[b.dataset.saveSlot]=captureColors();save();b.textContent="Saved ✓";setTimeout(()=>b.textContent="Save "+b.dataset.saveSlot,1200);});
  $$("[data-load-slot]",box).forEach(b=>b.onclick=()=>{const m=P.colorSlots[b.dataset.loadSlot];if(m){applyColors(m);syncQuickColors();}});
  $("#qolRandomColors").onclick=()=>{
    const rnd=()=>"#"+Math.floor(Math.random()*0xffffff).toString(16).padStart(6,"0");
    applyColors({s_accent:rnd(),s_upcolor:rnd(),s_dncolor:rnd(),s_ghostColor:rnd(),s_c_strikeColor:rnd()});syncQuickColors();
  };
}

function init(){buildDock();buildSettingsQoL();buildPresetsColors();buildMedia();applyFit();}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init);else init();
})();
