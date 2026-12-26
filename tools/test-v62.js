// v6.2 tests: next-strike shadow, sampled Level2, candle coalesce, axis cap
const fs = require("fs"), path = require("path"), root = path.join(__dirname, "..");
const rd = f => fs.readFileSync(path.join(root, f), "utf8");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++; console.log((c ? "PASS " : "FAIL ") + n + (d ? " — " + d : "")); };
const app = rd("app.js"), nat = rd("native-bridge.js"), html = rd("index.html"), sw = rd("sw.js");
const K = require(path.join(root, "knowledge.js"));

ok("version 6.2/55/v100/cache g", app.includes('android: "6.2", versionCode: 55') &&
  app.includes('web: "v100", cache: "20261225g"') && html.includes("app.js?v=20261225g") &&
  !html.includes("20261225f") && nat.includes('var VERSION = "6.2";') &&
  sw.includes("livepred-shell-v100") && app.includes('LP_BUILD.android==="6.2"'));

// next-strike: trend drifts, flat only in chop near strike
const up = K.nextStrike({price: 49801, strike: 49721, leftSec: 180, mom5Bps: 12,
  phase: "cruising", structure: "uptrend HH/HL", dnaPredUp: 65});
ok("next-strike UP drift beats flat copy", up && up.dir === "UP" &&
  up.predStrike > up.flatStrike && up.probUp > 55 && up.lo < up.predStrike && up.hi > up.predStrike,
  JSON.stringify(up));
const down = K.nextStrike({price: 49650, strike: 49721, leftSec: 240, mom5Bps: -14,
  phase: "accelerating", structure: "downtrend LH/LL"});
ok("next-strike DOWN drift", down && down.dir === "DOWN" && down.predStrike < down.flatStrike);
const flat = K.nextStrike({price: 49722, strike: 49721, leftSec: 600, mom5Bps: 0.5,
  phase: "neutral/chop"});
ok("next-strike FLAT in chop", flat && flat.dir === "FLAT" && Math.abs(flat.driftBps) < 1.5);
const exh = K.nextStrike({price: 49801, strike: 49721, leftSec: 180, mom5Bps: 12, phase: "exhausting"});
ok("exhaustion damps momentum drift", exh.driftBps < up.driftBps);
ok("next-strike no-data honest", K.nextStrike({price: 0, strike: 49721}) === null);
const g = K.gradeNextStrike(up, 49780);
ok("grade vs flat baseline", g && g.dirHit === true && g.beatFlat === true &&
  g.errBps < g.flatErrBps, JSON.stringify(g));
const st = K.nextStrikeStats([{grade: g}, {grade: K.gradeNextStrike(down, 49680)}]);
ok("next-strike stats", st.n === 2 && st.beatFlatPct >= 50 && st.maeBps != null);

// sampled Level2: top-20, walls, vanished, no-data
const book = {bids: Array.from({length: 30}, (_, i) => [String(50000 - i * 5), i === 2 ? "20" : "0.5"]),
              asks: Array.from({length: 30}, (_, i) => [String(50010 + i * 5), "0.5"])};
const l2 = K.level2Summary(book, null, 1000);
ok("L2 top-20 only, raw discarded", l2 && l2.levels.bids === 20 && l2.levels.asks === 20 &&
  !("bids" in l2) && l2.imbalance > 0.3 && l2.walls.length >= 1, JSON.stringify(l2.walls));
const book2 = {bids: Array.from({length: 20}, (_, i) => [String(50000 - i * 5), "0.5"]),
               asks: book.asks.slice(0, 20)};
const l2b = K.level2Summary(book2, l2, 1008);
ok("L2 vanished wall detected", l2b.vanished.length >= 1, JSON.stringify(l2b.vanished));
ok("L2 no-data honest", K.level2Summary(null, null, 1) === null &&
  K.level2Summary({bids: [], asks: []}, null, 1) === null);
const gl = K.gradeLevel2(l2, 50100);
ok("L2 grade hit", gl && gl.call === "UP" && gl.hit === true);

// coalesce: absolute-aligned buckets stable under pan (dip stays put)
const candles = Array.from({length: 60}, (_, i) =>
  [1700000100 + i * 60, 100 + i, i === 44 ? 80 : 101 + i, 102 + i, i === 44 ? 79 : 99 + i]);
const aggA = K.aggregate(candles, candles[0][0], candles[59][0] + 60, 12);
const aggB = K.aggregate(candles.slice(7), candles[7][0], candles[59][0] + 60, 12);
const dipA = aggA.find(c => c[4] <= 79), dipB = aggB.find(c => c[4] <= 79);
ok("coalesce dip bucket time-stable under pan", dipA && dipB && dipA[0] === dipB[0],
  (dipA && dipA[0]) + " vs " + (dipB && dipB[0]));
ok("app aggregate aligned + boundary keep-end",
  app.includes("absolute time-aligned buckets") &&
  app.includes("equal-priority boundary dup keeps prev window END") &&
  app.includes("pri > cur[2]"));

// axis cap pure behavior extracted from app.js
const capSrc = app.match(/function lpCapAxisSpan[\s\S]*?\n\}/)[0];
const lpCapAxisSpan = eval("(" + capSrc.replace("function lpCapAxisSpan", "function") + ")");
const [lo, hi] = lpCapAxisSpan(49000, 51000, 50000, 1.1);
ok("axis cap <=1.1% span around center", (hi - lo) / 50000 * 100 <= 1.1001 && lo < 50000 && hi > 50000,
  lo + "-" + hi);
const [lo2, hi2] = lpCapAxisSpan(49900, 50100, 50000, 1.1);
ok("axis cap leaves narrow axis alone", lo2 === 49900 && hi2 === 50100);
ok("axis cap wired, zoom-out respected",
  app.includes("lpCapAxisSpan(yMin, yMax") && app.includes("V.yz >= 1"));

// wiring: shadow only, tiles, self-check, sampling cadence
ok("next-strike freeze+grade wiring", app.includes("lpNsTrack") &&
  app.includes("frozen at 3m left") && app.includes("gradeNextStrike(NS.pend.pred, S.strike)"));
ok("L2 sampling 5-8s + track", app.includes("left < 90 ? 5 : 8") &&
  app.includes("lpL2Track(book.l2)") && app.includes("level2Summary(j,"));
ok("self-check new systems", app.includes('add("next-strike"') &&
  app.includes('add("level2"') && app.includes('add("chart-coalesce"'));
ok("no stub tile remains", !app.includes("Level2 no-data stub") &&
  !rd("knowledge.js").includes("no-data (stub)"));
ok("caps/mirror/kill untouched markers", !/nextStrike[\s\S]{0,200}mirror\s*=/.test(app));

console.log(`\nTEST-V62 ${pass} PASS ${fail} FAIL`);
process.exit(fail ? 1 : 0);
