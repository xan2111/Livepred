// v6.1.5 tests: folded benign tweaks from unsigned APK diff, properly signed rebuild
const fs=require("fs"),path=require("path"),root=path.join(__dirname,"..");
const rd=f=>fs.readFileSync(path.join(root,f),"utf8");
let pass=0,fail=0; const ok=(n,c,d="")=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n+(d?" — "+d:""));};
const app=rd("app.js"),nat=rd("native-bridge.js"),html=rd("index.html"),sw=rd("sw.js");
ok("version 6.1.5/54/v99/cache f",app.includes('android: "6.1.5", versionCode: 54')&&app.includes('web: "v99", cache: "20261225f"')&&html.includes("app.js?v=20261225f")&&!html.includes("20261225e"));
ok("native VERSION exact 6.1.5",nat.includes('var VERSION = "6.1.5";'));
ok("sw cache v99",sw.includes("livepred-shell-v99"));
ok("storage quota toast >82% once",app.includes("lpCheckStorageQuota")&&app.includes("pct > 0.82")&&app.includes("__lpStorageWarned"));
ok("quote helpers defined + wired kc",app.includes("function lpQuoteFrac")&&app.includes("function lpQuoteCents")&&app.includes("const kc = lpQuoteCents;"));
// behavior of the normalize logic (mirrors app.js)
const lpQuoteFrac=q=>{if(q==null||q==="")return null;const v=+q;if(!isFinite(v)||v<0||v>100)return null;return v<=1.0000001?v:v/100;};
const lpQuoteCents=q=>{const f=lpQuoteFrac(q);return f==null?null:Math.round(f*1000)/10;};
ok("quote frac/cents behavior",lpQuoteCents(0.14)===14&&lpQuoteCents(14)===14&&lpQuoteCents("0.705")===70.5&&lpQuoteCents(null)===null&&lpQuoteCents(101)===null&&lpQuoteCents(-1)===null);
ok("zoom reflow + light self-check",app.includes("void _shell.offsetHeight")&&app.includes("light self-check after zoom"));
ok("resume debounce 180ms",app.includes("_lastAt")&&app.includes("< 180"));
ok("self-check build expects 6.1.5",app.includes('LP_BUILD.android==="6.1.5"'));
console.log(`\nTEST-V615 ${pass} PASS ${fail} FAIL`); process.exit(fail?1:0);
