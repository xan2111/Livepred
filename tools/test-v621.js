// v6.2.1 tests: sim-lesson shadow guards, anti-averaging/flip,
// strengthened veto, next-strike damping, vertical pan/auto-follow.
// Synthetic-sim stays offline: guards are rules graded on REAL windows.
const fs = require("fs"), path = require("path"), root = path.join(__dirname, "..");
const rd = f => fs.readFileSync(path.join(root, f), "utf8");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++; console.log((c ? "PASS " : "FAIL ") + n + (d ? " — " + d : "")); };
const app = rd("app.js"), nat = rd("native-bridge.js"), html = rd("index.html"), sw = rd("sw.js");
const K = require(path.join(root, "knowledge.js"));

ok("version 6.2.1/56/v101/cache a", app.includes('android: "6.2.1", versionCode: 56') &&
  app.includes('web: "v101", cache: "20261226a"') && html.includes("app.js?v=20261226a") &&
  !html.includes("20261225g") && nat.includes('var VERSION = "6.2.1";') &&
  sw.includes("livepred-shell-v101") && app.includes('LP_BUILD.android==="6.2.1"') &&
  K.version === "6.2.1");

// fee-aware min edge by order size (sim rounding tax)
ok("fee 1@26c=2c, 100@26c=1.35c", K.feePerContractC(1, 26) === 2 &&
  K.feePerContractC(100, 26) === 1.35,
  K.feePerContractC(1, 26) + "/" + K.feePerContractC(100, 26));
const feeBlock = K.simGuard({side: "UP", leftSec: 420, ask: 26, edgeC: 1,
  contracts: 1, chaos: 70, cushionBps: 2});
ok("sim guard fee+chaos blocks", feeBlock.block && feeBlock.minEdgeC > 2 &&
  /fee-aware/.test(feeBlock.reason), feeBlock.reason);
const fat = K.simGuard({side: "UP", leftSec: 420, ask: 60, edgeC: 9,
  contracts: 25, chaos: 20, cushionBps: 12});
ok("sim guard fat edge orderly passes", !fat.block, JSON.stringify(fat.why));

// dead-side late + chaos/range stand-down + entry wait
const dead = K.simGuard({side: "UP", leftSec: 150, ask: 4, cushionBps: -20,
  edgeC: 6, contracts: 10, chaos: 30});
ok("dead-side late blocks", dead.block && dead.dead, dead.reason);
const chop = K.simGuard({side: "DOWN", leftSec: 420, ask: 55, edgeC: 1,
  contracts: 5, chaos: 55, regime: "range", cushionBps: 2});
ok("range/chop near-strike vote", chop.why.some(w => /range\/chop/.test(w)), chop.why.join(";"));
const early = K.simGuard({side: "UP", leftSec: 720, ask: 55, edgeC: 2,
  contracts: 5, chaos: 70, cushionBps: 8});
ok("early thin-edge wait vote", early.why.some(w => /wait/.test(w)), early.why.join(";"));

// anti-averaging: screenshot cluster (UPs at top, ask collapsing)
const avg = K.averagingGuard({side: "UP",
  entries: [{side: "UP", ask: 72, cushionBps: 12}, {side: "UP", ask: 68, cushionBps: 8}],
  ask: 54, cushionBps: -5, phase: "cruising", edgeC: 5});
ok("no averaging down blindly", avg.block && /averaging down/.test(avg.reason), avg.reason);
const avgOk = K.averagingGuard({side: "UP",
  entries: [{side: "UP", ask: 60, cushionBps: 5}, {side: "UP", ask: 62, cushionBps: 7}],
  ask: 64, cushionBps: 9, phase: "accelerating", strengthDir: 1,
  structure: "uptrend HH/HL", edgeC: 6});
ok("adding to winning confirmed trend allowed", !avgOk.block, JSON.stringify(avgOk.why));
const flip = K.averagingGuard({side: "DOWN",
  entries: [{side: "UP", ask: 65, cushionBps: 6}], ask: 40, cushionBps: -3, edgeC: 4});
ok("direction flip guard thin edge", flip.block && /flip/.test(flip.reason), flip.reason);
const flipFat = K.averagingGuard({side: "DOWN",
  entries: [{side: "UP", ask: 65, cushionBps: 6}], ask: 40, cushionBps: -3, edgeC: 10});
ok("direction flip fat edge allowed", !flipFat.block);
const phaseBlock = K.averagingGuard({side: "UP",
  entries: [{side: "UP", ask: 60, cushionBps: 5}], ask: 58, cushionBps: 3,
  phase: "reversing?", strengthSum: -140});
ok("phase/strength against repeat blocks", phaseBlock.block, phaseBlock.reason);

// strengthened confluence veto (structure/mom/L2/flip/chaos votes)
const veto = K.confluenceVeto({side: "UP", whaleDir: "DOWN",
  structure: "downtrend LH/LL", mom5Bps: -14, chaos: 40});
ok("veto whale+structure+mom", veto.veto && veto.votes >= 3, veto.reason);
const vetoNo = K.confluenceVeto({side: "UP", whaleDir: "UP",
  structure: "uptrend HH/HL", mom5Bps: 10, dnaPredUp: 72, strengthSum: 150});
ok("veto aligned flow passes", !vetoNo.veto);

// guard grading on real outcome after fees
const gLoss = K.gradeGuard({side: "UP", ask: 70}, false);
const gWin = K.gradeGuard({side: "UP", ask: 70}, true);
ok("gradeGuard saved when blocked loser", gLoss.savedC > 70 && !gLoss.won, JSON.stringify(gLoss));
ok("gradeGuard cost when blocked winner", gWin.savedC < 0 && gWin.won);
const gst = K.guardStats([{grade: gLoss}, {grade: gWin}]);
ok("guardStats", gst.n === 2 && gst.blockedWinPct === 50 && gst.avgSavedC != null);

// next-strike: cushion anchor stronger, momentum damped vs v6.2
const ns = K.nextStrike({price: 49801, strike: 49721, leftSec: 180,
  mom5Bps: 30, phase: "cruising"});
const nsNoMom = K.nextStrike({price: 49801, strike: 49721, leftSec: 180,
  mom5Bps: 0, phase: "cruising"});
ok("next-strike cushion anchor UP", ns.dir === "UP" && ns.predStrike > 49721);
ok("next-strike momentum damped (<6bps for 30bps mom5)",
  ns.driftBps - nsNoMom.driftBps < 6,
  "mom contribution " + (ns.driftBps - nsNoMom.driftBps).toFixed(2) + "bps");

// early-exit penalty
const xsEarly = K.exitScore({side: "UP", phase: "cruising", leftSec: 700, flipRisk: 20});
const xsLate = K.exitScore({side: "UP", phase: "cruising", leftSec: 300, flipRisk: 20});
ok("early-exit penalty holds more", xsEarly.score < xsLate.score &&
  xsEarly.why.some(w => /early-exit/.test(w)), xsEarly.score + " vs " + xsLate.score);

// vertical pan / auto-follow pure axis
const ySrc = app.match(/function lpYAxisWindow[\s\S]*?\n\}/)[0];
const lpYAxisWindow = eval("(" + ySrc.replace("function lpYAxisWindow", "function") + ")");
const [lo1, hi1, pan1, vis1] = lpYAxisWindow(49000, 49500, 49800, 0, true);
ok("auto-follow keeps high price visible", vis1 && 49800 <= hi1 && pan1 > 0, lo1 + "-" + hi1);
const [lo2, hi2, pan2, vis2] = lpYAxisWindow(49000, 49500, 48600, 0, true);
ok("auto-follow keeps low price visible", vis2 && 48600 >= lo2 && pan2 < 0, lo2 + "-" + hi2);
const [lo3, hi3, pan3] = lpYAxisWindow(49000, 49500, 49250, 999999, false);
ok("manual yPan clamped ±2%", pan3 <= 49250 * 0.02 + 1 && hi3 - lo3 === 500, "pan=" + pan3);
const [, , pan4, vis4] = lpYAxisWindow(49000, 49500, 49250, 200, false);
ok("manual yPan shifts axis, price still visible", pan4 === 200 && vis4);

// wiring: shadow defaults, toggles, grading, self-check, follow button
ok("sim guards shadow default, avg guard on",
  rd("knowledge.js").includes("simGuards:false,avgGuard:true"));
ok("guard real grading wiring", app.includes("lpGuardTrack") &&
  app.includes("gradeGuard(r, settle >= +row.strike)") &&
  app.includes("synthetic-sim offline"));
ok("auto guard wiring + why", app.includes("averagingGuard({side, entries: winEntries") &&
  app.includes("simGuard({side, leftSec: m.left") &&
  app.includes("entries this window:"));
ok("self-check guards + ypan", app.includes('add("auto-guards"') &&
  app.includes('add("chart-ypan"'));
ok("follow toggle + vertical drag wiring", html.includes('id="czFollow"') &&
  app.includes("V.yFollow = false") && app.includes("a.dy / V.PH") &&
  app.includes("centerDy"));
ok("caps/mirror/kill untouched markers",
  !/simGuard[\s\S]{0,300}mirror\s*=/.test(app) &&
  !/averagingGuard[\s\S]{0,300}kDemo\s*=/.test(app));

console.log(`\nTEST-V621 ${pass} PASS ${fail} FAIL`);
process.exit(fail ? 1 : 0);
