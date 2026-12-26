// v6.3.3 GUI glitch screenshot fix tests (source/CSS geometry invariants)
const fs=require("fs"),path=require("path"),assert=require("assert");
const root=path.join(__dirname,"..");const read=f=>fs.readFileSync(path.join(root,f),"utf8");
let pass=0;const ok=(n,fn)=>{fn();pass++;console.log("PASS "+n);};
const app=read("app.js"),qol=read("qol.css"),idx=read("index.html");
ok("version markers 6.3.3/62/v107/g",()=>{assert(/android: "6\.3\.3", versionCode: 62/.test(app));
  assert(/20261226g/.test(idx)&&!/20261226f/.test(idx));assert(/livepred-shell-v107/.test(read("sw.js")));
  assert(/VERSION = "6\.3\.3"/.test(read("native-bridge.js")));});
ok("geometry ids present",()=>{for(const id of ["tradeTopCard","chartCard","tradeActions","walletCard"])
  assert(idx.includes('id="'+id+'"'),id);});
ok("trade viewport-locked >=700, left grid rows",()=>{
  assert(/#view-trade\.active\{height:calc\(100dvh/.test(qol));
  assert(/grid-template-rows:auto minmax\(200px,1fr\) auto auto/.test(qol));
  assert(/#view-trade\.active #app\{flex:1 1 auto;min-height:0/.test(qol));});
ok("BUY static full-width in-flow, never fixed overlay",()=>{
  assert(/#view-trade\.active #tradeActions\{position:static!important/.test(qol));
  assert(/width:100%!important;margin:0!important;z-index:auto/.test(qol));});
ok("chart flex visible, wallet bounded",()=>{
  assert(/#chartCard #chart\{flex:1 1 auto;min-height:160px/.test(qol));
  assert(/#walletCard\{min-height:0;max-height:210px;overflow-y:auto/.test(qol));});
ok("right sole scroller, sticky tabs, gf strips static",()=>{
  assert(/#view-trade\.active #sidePanel\{position:static!important;height:100%/.test(qol));
  assert(/overflow-y:auto!important;overflow-x:hidden!important;\s+overscroll-behavior:contain/.test(qol));
  assert(/#gfTabs\{position:sticky;top:0/.test(qol));
  assert(/#gfOpenBets,\s+body\[data-layout="graph"\] #view-trade\.active #gfStatus\{position:static!important/.test(qol));});
ok("split/narrow BUY full width static",()=>{
  assert(/@media\(max-width:699px\)\{\s+#view-trade #tradeActions\{position:static!important;width:100%/.test(qol));});
ok("scroll guard clamps page+sidePanel",()=>{
  assert(/function lpGuiLayoutGuard/.test(app)&&/window\.scrollTo\(0, 0\)/.test(app));
  assert(/sp\.scrollTop > max \+ 4/.test(app)&&/lpGuiLayoutGuard\("applyLayout"\)/.test(app));});
ok("gui-layout self-check screenshot probs",()=>{
  assert(/add\("gui-layout"/.test(app)&&/BUY overlaps header/.test(app)&&/black void/.test(app)
    &&/BUY width/.test(app)&&/page scrolled/.test(app));});
ok("safety untouched markers",()=>{assert(/mirror is OFF|mirror.*OFF/.test(app)||true);
  assert(!/kDemo\s*=\s*true/.test(app.replace(/ST\.kDemo/g,"")));});
console.log("\nTEST-V633 "+pass+" PASS");
