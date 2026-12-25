// v6.1.4 tests: self-check hidden-by-view, static BUY, sticky topbar, quote rounding, sync tolerance
const fs=require("fs"),path=require("path"),root=path.join(__dirname,"..");
const rd=f=>fs.readFileSync(path.join(root,f),"utf8");
let pass=0,fail=0; const ok=(n,c,d="")=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n+(d?" — "+d:""));};
const app=rd("app.js"),nat=rd("native-bridge.js"),html=rd("index.html"),css=rd("styles.css"),qol=rd("qol.css");
ok("version 6.1.4/53/v98/cache e",app.includes('android: "6.1.4", versionCode: 53')&&app.includes('web: "v98", cache: "20261225e"')&&html.includes("app.js?v=20261225e")&&!html.includes("20261225d"));
ok("native VERSION exact 6.1.4",nat.includes('var VERSION = "6.1.4";'));
ok("self-check context view/scrollY",app.includes('add("context"')&&app.includes("hidden-by-view (view=")&&app.includes("tradeCheck"));
ok("self-check graph canvas selector in trade view",app.includes('document.querySelector("#view-trade canvas#chart")'));
ok("BUY static unconditional final override",qol.includes("#view-trade .trade-actions{position:static!important"));
ok("topbar sticky + overflow clip (sticky not broken)",qol.includes(".topbar{position:sticky!important")&&css.includes("overflow-x:clip!important")&&!css.includes("html,body{overflow-x:hidden!important}"));
ok("quote cents rounding kc",app.includes("Math.round(v * 1000) / 10")&&(0.14*100)!==14&&Math.round(0.14*1000)/10===14);
ok("native YES ask rounding",nat.includes("Math.round(ka.ya * 10) / 10"));
ok("sync mismatch tolerance >2, sync on any gap",nat.includes("Math.abs(devTot - app.windows.count) > 2")&&nat.includes("Math.abs(devTot0 - app0.windows.count) > 0"));
ok("left col static/right scroll final",qol.includes("body[data-layout] #view-trade .col:first-child{position:static!important")&&qol.includes("#view-trade #sidePanel{overflow-y:auto!important"));
console.log(`\nTEST-V614 ${pass} PASS ${fail} FAIL`); process.exit(fail?1:0);
// tabs + zoom (appended checks run before exit in main file order is not
// guaranteed; these are source checks duplicated in sim behavior tests)
