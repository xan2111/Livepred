// Livepred Learning Loop (v63): on-device calibration fine-tuning for the
// local model, graph-event gates, forecast-learner audit, learning report
// + curves. Shadow-first: calibration only changes the DISPLAYED local
// probability (grading/gate stay raw), proven events only reach
// Call Maker/auto behind an explicit user toggle (default OFF), and
// nothing here can place orders, arm mirror/auto, or raise caps.
(function () {
  "use strict";
  /* lp-learning-pure:start */
  function lpLearnClamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function lpLearnSigmoid(z) { return 1 / (1 + Math.exp(-lpLearnClamp(z, -30, 30))); }
  function lpLearnLogit(p) {
    p = lpLearnClamp(+p || 0.5, 1e-4, 1 - 1e-4);
    return Math.log(p / (1 - p));
  }
  function lpLearnApplyCal(p, cal) {
    if (!cal || !isFinite(cal.a) || !isFinite(cal.b)) return p;
    return lpLearnSigmoid(cal.a * lpLearnLogit(p) + cal.b);
  }
  function lpLearnBucket(minsLeft) {
    if (minsLeft == null || !isFinite(minsLeft)) return "unknown";
    if (minsLeft >= 11) return "11-15m";
    if (minsLeft >= 6) return "6-10m";
    if (minsLeft >= 1) return "1-5m";
    return "close";
  }
  // Flatten graded windows to snapshot rows (raw prob, outcome, bucket).
  // Bounded: newest 400 windows.
  function lpLearnRows(graded) {
    var rows = [];
    var wins = (graded || []).filter(function (g) {
      return g && g.up != null && Array.isArray(g.snaps) && g.snaps.length;
    }).slice(-400);
    wins.forEach(function (g) {
      g.snaps.forEach(function (s) {
        if (s && s.pUp != null && isFinite(s.pUp))
          rows.push({close: g.close, p: +s.pUp, up: g.up ? 1 : 0,
            minsLeft: s.minsLeft, bucket: lpLearnBucket(s.minsLeft)});
      });
    });
    return rows;
  }
  function lpLearnMetrics(rows, cal) {
    if (!rows || !rows.length) return {n: 0, logLoss: null, brier: null, acc: null};
    var ll = 0, br = 0, hits = 0;
    rows.forEach(function (r) {
      var q = lpLearnClamp(lpLearnApplyCal(r.p, cal), 1e-6, 1 - 1e-6);
      ll += -(r.up ? Math.log(q) : Math.log(1 - q));
      br += Math.pow(q - r.up, 2);
      if ((q >= 0.5) === !!r.up) hits++;
    });
    return {n: rows.length, logLoss: ll / rows.length,
      brier: br / rows.length, acc: hits / rows.length};
  }
  // Platt scaling on logit(p): q = sigmoid(a*logit(p)+b), Newton steps
  // with an L2 prior toward identity (a=1,b=0) so small samples cannot
  // whip the calibration around. Params hard-clamped.
  function lpLearnFitPlatt(rows) {
    var a = 1, b = 0, lam = 2;
    if (!rows || rows.length < 10) return {a: 1, b: 0, n: rows ? rows.length : 0};
    for (var iter = 0; iter < 60; iter++) {
      var ga = lam * (a - 1), gb = lam * b;
      var haa = lam, hab = 0, hbb = lam;
      for (var i = 0; i < rows.length; i++) {
        var x = lpLearnLogit(rows[i].p);
        var q = lpLearnSigmoid(a * x + b);
        var d = q - rows[i].up, w = Math.max(q * (1 - q), 1e-6);
        ga += d * x; gb += d;
        haa += w * x * x; hab += w * x; hbb += w;
      }
      var det = haa * hbb - hab * hab;
      if (!(Math.abs(det) > 1e-12)) break;
      var da = (hbb * ga - hab * gb) / det;
      var db = (haa * gb - hab * ga) / det;
      a = lpLearnClamp(a - da, 0.3, 2.5);
      b = lpLearnClamp(b - db, -1.5, 1.5);
      if (Math.abs(da) < 1e-7 && Math.abs(db) < 1e-7) break;
    }
    return {a: +a.toFixed(4), b: +b.toFixed(4), n: rows.length};
  }
  // Walk-forward validation: fit on past windows, test on the recent
  // holdout (split by window close so snapshots never leak across).
  // Apply only with >=50 graded windows AND holdout log loss AND Brier
  // both improving by a real margin.
  // Hysteresis (v71 simulation): calibration flip-flopped apply/reject.
  // Once applied, removal needs a stronger/persistent failure; once
  // rejected, applying needs a stronger win. Pure decision helper.
  function lpLearnCalDecision(ev, prev) {
    prev = prev || {};
    if (!ev || ev.status === "not-enough")
      return {action: "hold", reason: "not-enough-data"};
    var gain = ev.raw && ev.calMetrics
      ? Math.min(ev.raw.logLoss - ev.calMetrics.logLoss,
                 ev.raw.brier - ev.calMetrics.brier) : 0;
    var applied = !!prev.applied;
    var streak = prev.streak || 0; // consecutive evals opposing current state
    if (ev.status === "apply") {
      if (applied) return {action: "keep-applied", gain: gain, streak: 0};
      // Re-applying after a rejection needs stronger evidence or persistence.
      if (prev.everRejected && gain < 0.004 && streak < 1)
        return {action: "hold-rejected", gain: gain, streak: streak + 1,
          reason: "hysteresis: need stronger/persistent win to re-apply"};
      return {action: "apply", gain: gain, streak: 0};
    }
    // ev.status === reject
    if (!applied) return {action: "keep-rejected", gain: gain, streak: 0};
    // Removing an applied calibration needs clear failure or persistence:
    // gain is negative when cal is worse; small negative = noise, hold.
    if (gain > -0.004 && streak < 1)
      return {action: "hold-applied", gain: gain, streak: streak + 1,
        reason: "hysteresis: small holdout dip, keeping calibration one more review"};
    return {action: "remove", gain: gain, streak: 0};
  }
  function lpLearnEvalCalibration(graded) {
    var wins = (graded || []).filter(function (g) {
      return g && g.up != null && Array.isArray(g.snaps) && g.snaps.length;
    }).slice(-400);
    var n = wins.length;
    if (n < 50) return {status: "not-enough", n: n, need: 50,
      msg: "not enough data (n=" + n + " graded windows, need 50)"};
    var cut = Math.max(10, Math.floor(n * 0.7));
    var trainRows = lpLearnRows(wins.slice(0, cut));
    var holdRows = lpLearnRows(wins.slice(cut));
    var cal = lpLearnFitPlatt(trainRows);
    var raw = lpLearnMetrics(holdRows, null);
    var calM = lpLearnMetrics(holdRows, cal);
    var buckets = {};
    ["11-15m", "6-10m", "1-5m"].forEach(function (bk) {
      var br = holdRows.filter(function (r) { return r.bucket === bk; });
      if (br.length >= 5) buckets[bk] = {
        n: br.length, raw: lpLearnMetrics(br, null),
        cal: lpLearnMetrics(br, cal)};
    });
    var improves = raw.logLoss - calM.logLoss >= 0.0015 &&
      raw.brier - calM.brier >= 0.0015;
    return {status: improves ? "apply" : "reject", n: n,
      trainWindows: cut, holdoutWindows: n - cut,
      cal: cal, raw: raw, calMetrics: calM, buckets: buckets,
      msg: improves
        ? "calibration improves holdout log loss " + raw.logLoss.toFixed(4) +
          "→" + calM.logLoss.toFixed(4) + ", Brier " + raw.brier.toFixed(4) +
          "→" + calM.brier.toFixed(4)
        : "calibration does not beat raw on recent holdout (log loss " +
          raw.logLoss.toFixed(4) + "→" + calM.logLoss.toFixed(4) +
          ", Brier " + raw.brier.toFixed(4) + "→" + calM.brier.toFixed(4) +
          ") — keeping raw"};
  }
  function lpLearnWilsonLo(holds, n) {
    if (!n) return null;
    var z = 1.96, p = holds / n;
    var den = 1 + z * z / n;
    var mid = (p + z * z / (2 * n)) / den;
    var half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den;
    return Math.max(0, mid - half);
  }
  // Event gate: Learning <30 graded, Watching 30-99, Proven >=100 with
  // positive shadow edge after costs AND reversal-hold CI lower bound
  // above 50%, else Rejected at >=100.
  function lpLearnEventGate(s) {
    s = s || {};
    var graded = s.graded || 0;
    var edge = Math.max(s.fadeAvg != null ? s.fadeAvg : -Infinity,
                        s.followAvg != null ? s.followAvg : -Infinity);
    var best = (s.fadeAvg != null && (s.followAvg == null || s.fadeAvg >= s.followAvg))
      ? "fade" : "follow";
    var ciLo = s.holdN ? lpLearnWilsonLo(s.holds || 0, s.holdN) : null;
    var state;
    if (graded < 30) state = "Learning";
    else if (graded < 100) state = "Watching";
    else if (edge > 0 && ciLo != null && ciLo > 0.5) {
      // Anti-leakage: historical backfill can reach Watching only.
      // Proven (live influence) needs 100 real-time recorded graded.
      // v73: history-only (gradedLive 0/undefined, gradedHist>0) must
      // never reach Proven — simulation caught gradedLive undefined
      // being treated as eligible when no live events existed.
      var liveN = s.gradedLive != null ? s.gradedLive : 0;
      state = ((s.gradedHist || 0) > 0 ? liveN >= 100
        : (s.gradedLive == null || liveN >= 100))
        ? "Proven" : "Watching";
    }
    else state = "Rejected";
    return {type: s.type, label: s.label || s.type, state: state,
      graded: graded, gradedLive: s.gradedLive != null ? s.gradedLive : 0,
      gradedHist: s.gradedHist || 0,
      histCapped: state === "Watching" && graded >= 100 &&
        (s.gradedHist || 0) > 0 &&
        (s.gradedLive == null || s.gradedLive < 100), edge: isFinite(edge) ? edge : null, best: best,
      holdPct: s.holdPct != null ? s.holdPct : null,
      ciLo: ciLo != null ? +ciLo.toFixed(3) : null,
      fadeSide: s.fadeSide || null};
  }
  function lpLearnForecastAudit(cal) {
    cal = cal || {};
    var fixes = Array.isArray(cal.perCandle) ? cal.perCandle : [];
    var maxFix = 0, capped = 0;
    fixes.forEach(function (f) {
      if (f == null || !isFinite(f)) return;
      maxFix = Math.max(maxFix, Math.abs(f));
      if (Math.abs(f) >= 0.0025) capped++;
    });
    var runaway = maxFix > 0.0025 + 1e-9 ||
      (cal.endScale != null && (cal.endScale < 0.7 || cal.endScale > 1.15)) ||
      (cal.trust != null && (cal.trust < 0.05 || cal.trust > 1));
    return {n: cal.n || 0, trust: cal.trust != null ? cal.trust : null,
      endScale: cal.endScale != null ? cal.endScale : 1,
      maxFixBps: Math.round(maxFix * 10000 * 10) / 10,
      cappedMinutes: capped, runaway: !!runaway,
      msg: "forecast learner: " + (cal.n || 0) + " graded · trust " +
        (cal.trust != null ? Math.round(cal.trust * 100) + "%" : "—") +
        " · end scale ×" + (cal.endScale != null ? cal.endScale.toFixed(2) : "1.00") +
        " · biggest per-minute correction " +
        (Math.round(maxFix * 10000 * 10) / 10) + "bps" +
        (capped ? " (" + capped + " at cap)" : "") +
        (runaway ? " · RUNAWAY — corrections out of bounds" : " · within caps")};
  }
  function lpLearnDue(lastRun, now, force) {
    if (force) return true;
    if (!lastRun) return true;
    return now - lastRun >= 24 * 3600;
  }
  // ---- curve data prep -------------------------------------------------
  function lpLearnAccCurve(graded, trustHist) {
    var wins = (graded || []).filter(function (g) { return g && g.dirHit != null; });
    var series = {local: [], model: [], quote: []};
    function roll(key) {
      var out = [];
      for (var i = 0; i < wins.length; i++) {
        var slice = wins.slice(Math.max(0, i - 19), i + 1)
          .map(function (g) { return g[key]; })
          .filter(function (x) { return x != null; });
        if (slice.length >= 5)
          out.push({i: i + 1, t: wins[i].close,
            acc: slice.reduce(function (a, b) { return a + b; }, 0) / slice.length,
            n: slice.length});
      }
      return out;
    }
    series.local = roll("dirHit");
    series.model = roll("modelHit");
    series.quote = roll("quoteHit");
    series.trust = (trustHist || []).filter(function (x) {
      return x && x.trust != null && isFinite(x.trust);
    }).map(function (x, i) { return {i: i + 1, t: x.t, acc: x.trust}; });
    series.total = wins.length;
    series.smallSample = wins.length < 20;
    return series;
  }
  function lpLearnCalibCurve(graded, cal) {
    var edges = [50, 60, 70, 80, 90, 100];
    function buckets(useCal) {
      var out = edges.slice(0, -1).map(function (lo, i) {
        return {lo: lo, hi: edges[i + 1], n: 0, hits: 0, confSum: 0};
      });
      (graded || []).forEach(function (g) {
        if (!g || !g.openPred || g.openPred.pUp == null || g.up == null) return;
        var p = useCal ? lpLearnApplyCal(g.openPred.pUp, cal) : g.openPred.pUp;
        var conf = Math.max(p, 1 - p) * 100;
        var hit = ((p >= 0.5) === !!g.up) ? 1 : 0;
        for (var i = 0; i < out.length; i++) {
          if (conf >= out[i].lo && (conf < out[i].hi || i === out.length - 1)) {
            out[i].n++; out[i].hits += hit; out[i].confSum += conf; break;
          }
        }
      });
      return out.map(function (b) {
        return {lo: b.lo, hi: b.hi, n: b.n,
          conf: b.n ? b.confSum / b.n : (b.lo + b.hi) / 2,
          hitRate: b.n ? b.hits / b.n * 100 : null};
      });
    }
    return {raw: buckets(false), cal: cal ? buckets(true) : null,
      total: (graded || []).length};
  }
  function lpLearnEventCurve(events) {
    var by = {};
    (events || []).filter(function (e) { return e && e.graded && e.type; })
      .sort(function (a, b) { return a.t - b.t; })
      .forEach(function (e) { (by[e.type] = by[e.type] || []).push(e); });
    return Object.keys(by).sort(function (a, b) {
      return by[b].length - by[a].length;
    }).slice(0, 3).map(function (type) {
      var holds = 0, holdN = 0, fade = 0, follow = 0;
      var pts = by[type].map(function (e, i) {
        if (e.reversalHold != null) { holdN++; if (e.reversalHold) holds++; }
        if (e.shadow) { fade += e.shadow.fadePnl; follow += e.shadow.followPnl; }
        return {i: i + 1, t: e.t,
          holdPct: holdN ? holds / holdN * 100 : null,
          fade: +fade.toFixed(4), follow: +follow.toFixed(4)};
      });
      return {type: type, n: by[type].length, pts: pts,
        thresholds: [30, 100]};
    });
  }
  // Proven-event signal: only when toggle ON and a live event type is
  // Proven. Adjustment capped at +2c of edge; caps/min-edge unchanged
  // downstream (this only nudges the edge estimate, never bypasses).
  function lpLearnSignal(gates, liveTypes, toggleOn) {
    if (!toggleOn || !gates || !liveTypes || !liveTypes.length) return null;
    for (var i = 0; i < liveTypes.length; i++) {
      var g = gates[liveTypes[i]];
      if (g && g.state === "Proven" && g.edge > 0 && g.fadeSide) {
        var side = g.best === "fade" ? g.fadeSide
          : (g.fadeSide === "UP" ? "DOWN" : "UP");
        return {type: g.type, side: side, best: g.best,
          adjC: Math.min(2, Math.max(0, g.edge * 100))};
      }
    }
    return null;
  }
  // ---- Candle Swap / Timing-Offset Analyzer (v63) -----------------------
  // "That candle was wrong there, but swapped with this other wrong one
  // they become right" — tested three ways per graded forecast:
  // as-is, best time-shift (-5..+5m), and optimal assignment (Hungarian)
  // of forecast candle values to actual minutes. Shadow-first: a timing
  // correction can only apply after >=30 graded forecasts prove a
  // consistent lag AND the user turns its toggle on (default off).
  function lpSwapTol(opts, i) {
    if (opts && Array.isArray(opts.tolerances) &&
        isFinite(opts.tolerances[i])) return Math.abs(opts.tolerances[i]);
    var base = opts && isFinite(opts.tolPct) ? Math.abs(opts.tolPct) : 0.05;
    return base * (1 + lpLearnClamp(i || 0, 0, 14) / 60);
  }
  function lpSwapErrPct(f, a) { return (f - a) / Math.abs(a) * 100; }
  function lpSwapRight(f, a, opts, i) {
    return Math.abs(lpSwapErrPct(f, a)) < lpSwapTol(opts, i);
  }
  function lpSwapMedian(xs) {
    if (!xs.length) return null;
    var s = xs.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function lpSwapCorr(xs, ys) {
    var n = Math.min(xs.length, ys.length);
    if (n < 4) return null;
    var mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    var num = 0, dx = 0, dy = 0;
    for (i = 0; i < n; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      dx += Math.pow(xs[i] - mx, 2); dy += Math.pow(ys[i] - my, 2);
    }
    if (!(dx > 0) || !(dy > 0)) return null;
    return +(num / Math.sqrt(dx * dy)).toFixed(3);
  }
  // Hungarian algorithm (min cost, square matrix, O(n^3)).
  // Returns assignment[row] = col.
  function lpSwapHungarian(cost) {
    var n = cost.length;
    if (!n) return [];
    var u = new Array(n + 1).fill(0), v = new Array(n + 1).fill(0);
    var p = new Array(n + 1).fill(0), way = new Array(n + 1).fill(0);
    for (var i = 1; i <= n; i++) {
      p[0] = i;
      var j0 = 0, minv = new Array(n + 1).fill(Infinity);
      var used = new Array(n + 1).fill(false);
      do {
        used[j0] = true;
        var i0 = p[j0], delta = Infinity, j1 = 0;
        for (var j = 1; j <= n; j++) {
          if (used[j]) continue;
          var cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (var jj = 0; jj <= n; jj++) {
          if (used[jj]) { u[p[jj]] += delta; v[jj] -= delta; }
          else minv[jj] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do {
        var jn = way[j0];
        p[j0] = p[jn];
        j0 = jn;
      } while (j0);
    }
    var ans = new Array(n).fill(-1);
    for (var k = 1; k <= n; k++) if (p[k]) ans[p[k] - 1] = k - 1;
    return ans;
  }
  // forecast/actual: arrays of minute closes (index 0 = M1), nulls ok.
  // Shift +s means forecast candle i matches actual minute i+s: the
  // predicted move happened s minutes LATER than forecast (forecast was
  // early), so the correction delays the future curve by s minutes.
  function lpSwapAnalyze(forecast, actual, opts) {
    opts = opts || {};
    var idx = [];
    for (var i = 0; i < 15; i++) {
      var f = forecast && forecast[i], a = actual && actual[i];
      if (f != null && a != null && isFinite(f) && isFinite(a) && f > 0 && a > 0)
        idx.push(i);
    }
    if (idx.length < 8) return null;
    var rightAsIs = 0, errs = [];
    idx.forEach(function (i) {
      var e = lpSwapErrPct(forecast[i], actual[i]);
      errs.push(e);
      if (Math.abs(e) < lpSwapTol(opts, i)) rightAsIs++;
    });
    var n = idx.length, wrongAsIs = n - rightAsIs;
    // (b) best time-shift -5..+5
    var shifts = [];
    for (var s = -5; s <= 5; s++) {
      var pairs = idx.filter(function (i) {
        var j = i + s;
        return j >= 0 && j < 15 && actual[j] != null &&
          isFinite(actual[j]) && actual[j] > 0;
      });
      if (pairs.length < 8) continue;
      var r = 0, mae = 0;
      pairs.forEach(function (i) {
        var e = Math.abs(lpSwapErrPct(forecast[i], actual[i + s]));
        mae += e;
        if (e < lpSwapTol(opts, i + s)) r++;
      });
      shifts.push({shift: s, n: pairs.length, right: r,
        wrong: pairs.length - r, rightRate: r / pairs.length,
        maePct: mae / pairs.length});
    }
    var best = shifts.slice().sort(function (x, y) {
      var sx = x.rightRate - Math.abs(x.shift) * 0.005;
      var sy = y.rightRate - Math.abs(y.shift) * 0.005;
      return sy - sx || x.maePct - y.maePct ||
        Math.abs(x.shift) - Math.abs(y.shift);
    })[0] || {shift: 0, n: n, right: rightAsIs, wrong: wrongAsIs,
      rightRate: rightAsIs / n, maePct: null};
    // Shape correlation at best shift: minute-to-minute changes.
    var bf = [], ba = [], lf = [], la = [];
    idx.forEach(function (i) {
      var j = i + best.shift;
      if (j >= 0 && j < 15 && actual[j] != null && isFinite(actual[j])) {
        lf.push(forecast[i]); la.push(actual[j]);
      }
    });
    for (var k = 1; k < lf.length; k++) {
      bf.push((lf[k] - lf[k - 1]) / lf[k - 1] * 100);
      ba.push((la[k] - la[k - 1]) / la[k - 1] * 100);
    }
    var shapeCorr = lpSwapCorr(bf, ba);
    var levelCorr = lpSwapCorr(lf, la);
    // Level check: remove median bias, recount.
    var biasPct = lpSwapMedian(errs);
    var rightLevel = 0;
    if (biasPct != null) idx.forEach(function (i) {
      var adj = forecast[i] / (1 + biasPct / 100);
      if (lpSwapRight(adj, actual[i], opts, i)) rightLevel++;
    });
    // (c) optimal assignment: swap forecast values among actual minutes.
    var cost = idx.map(function (i) {
      return idx.map(function (j) {
        var e = Math.abs(lpSwapErrPct(forecast[i], actual[j]));
        return (e < lpSwapTol(opts, j) ? 0 : 1000) + Math.min(e, 5);
      });
    });
    var assign = lpSwapHungarian(cost);
    var rightSwapped = 0, rescued = [], mapping = [];
    idx.forEach(function (i, ri) {
      var j = idx[assign[ri]];
      var e = lpSwapErrPct(forecast[i], actual[j]);
      var ok = Math.abs(e) < lpSwapTol(opts, j);
      if (ok) rightSwapped++;
      mapping.push({fMin: i + 1, aMin: j + 1, right: ok,
        errPct: +e.toFixed(4)});
      if (ok && j !== i && !lpSwapRight(forecast[i], actual[i], opts, i))
        rescued.push({fMin: i + 1, aMin: j + 1, errPct: +e.toFixed(4)});
    });
    // Direction: forecast end vs anchor sign against actual end.
    var anchor = opts.anchor != null && isFinite(opts.anchor) && opts.anchor > 0
      ? opts.anchor : actual[idx[0]];
    var fEnd = forecast[idx[idx.length - 1]];
    var aEnd = actual[idx[idx.length - 1]];
    var dirRight = ((fEnd >= anchor) === (aEnd >= anchor));
    // Classify failure mode plainly.
    var avgTol = idx.reduce(function (sum, i) {
      return sum + lpSwapTol(opts, i);
    }, 0) / n;
    var shiftGain = best.right - rightAsIs;
    var levelGain = rightLevel - rightAsIs;
    var timingFix = best.shift !== 0 && shiftGain >= 2 &&
      best.rightRate >= 0.6 && best.wrong <= Math.max(2, wrongAsIs - 2);
    var levelFix = biasPct != null && Math.abs(biasPct) >= avgTol &&
      levelGain >= 2 && (n - rightLevel) <= Math.max(2, wrongAsIs - 2);
    var mode, modeLabel;
    if (wrongAsIs === 0) { mode = "right"; modeLabel = "Right as-is"; }
    else if (timingFix && levelFix) { mode = "mixed"; modeLabel = "Mixed (timing + level)"; }
    else if (timingFix) { mode = "timing"; modeLabel = "Timing wrong"; }
    else if (levelFix) { mode = "level"; modeLabel = "Level wrong"; }
    else if (!dirRight && rightSwapped - rightAsIs < 2) {
      mode = "direction"; modeLabel = "Direction wrong";
    } else if (rightSwapped - rightAsIs >= 3 && best.shift === 0) {
      mode = "mixed"; modeLabel = "Mixed (swaps help, no clean shift)";
    } else { mode = "shape"; modeLabel = "Shape wrong"; }
    var msg;
    if (mode === "right")
      msg = "All " + n + " candles right as-is — nothing to swap.";
    else if (mode === "timing")
      msg = wrongAsIs + " wrong as-is → " + best.wrong + " wrong if " +
        "shifted " + (best.shift > 0 ? "+" : "") + best.shift +
        "m: candles were right, just " + Math.abs(best.shift) +
        " minute" + (Math.abs(best.shift) === 1 ? "" : "s") +
        (best.shift > 0 ? " early" : " late") + " — timing error, not level.";
    else if (mode === "level")
      msg = wrongAsIs + " wrong as-is → " + (n - rightLevel) +
        " wrong after removing a " + (biasPct >= 0 ? "+" : "") +
        biasPct.toFixed(3) + "% level bias: shape was fine, level was off.";
    else if (mode === "direction")
      msg = wrongAsIs + " wrong as-is and the end direction missed — " +
        "no shift or swap fixes a wrong call.";
    else if (mode === "shape")
      msg = wrongAsIs + " wrong as-is, best shift " +
        (best.shift > 0 ? "+" : "") + best.shift + "m still leaves " +
        best.wrong + " wrong, swaps only reach " + rightSwapped + "/" + n +
        " right: the path shape itself was wrong.";
    else
      msg = wrongAsIs + " wrong as-is → " + best.wrong + " wrong shifted " +
        (best.shift > 0 ? "+" : "") + best.shift + "m, " +
        (n - rightSwapped) + " wrong swapped: mixed timing/level/shape.";
    var cats = lpSwapCatStats(idx.map(function (i) {
      return lpSwapCategory(forecast[i], actual[i], opts.anchor,
        opts.strike, lpSwapTol(opts, i));
    }));
    return {v: 1, n: n, rightAsIs: rightAsIs, wrongAsIs: wrongAsIs,
      cats: cats,
      bestShift: best.shift, rightShifted: best.right,
      wrongShifted: best.wrong, shiftedN: best.n,
      shiftMaePct: best.maePct != null ? +best.maePct.toFixed(4) : null,
      rightSwapped: rightSwapped, wrongSwapped: n - rightSwapped,
      rightLevel: rightLevel, biasPct: biasPct != null
        ? +biasPct.toFixed(4) : null,
      shapeCorr: shapeCorr, levelCorr: levelCorr,
      dirRight: dirRight, mode: mode, modeLabel: modeLabel, msg: msg,
      rescued: rescued.slice(0, 6), mapping: mapping,
      shifts: shifts.map(function (x) {
        return {shift: x.shift, right: x.right, n: x.n,
          maePct: +x.maePct.toFixed(4)};
      })};
  }
  // Wrong-but-right categories (mirror app.js lpCandleCategory/weights).
  function lpSwapCategory(fc, actual, anchor, strike, tolPct) {
    var tol = tolPct != null && isFinite(tolPct) ? Math.abs(tolPct) : 0.03;
    if (!(fc > 0) || !(actual > 0)) return null;
    var errPct = lpSwapErrPct(fc, actual);
    if (Math.abs(errPct) < tol)
      return {cat: "right", symbol: "✓", credit: 1};
    var ref = anchor != null && anchor > 0 ? anchor : strike;
    var predMove = ref != null ? fc - ref : 0;
    var actMove = ref != null ? actual - ref : 0;
    var flat = ref != null ? Math.abs(ref) * tol / 200 : 0;
    var sameSide = strike != null && strike > 0
      ? (fc >= strike) === (actual >= strike) : true;
    var dirRight = Math.abs(predMove) > flat &&
      Math.abs(actMove) > flat &&
      Math.sign(predMove) === Math.sign(actMove);
    if (sameSide && dirRight && Math.abs(actMove) > Math.abs(predMove))
      return {cat: "overshoot", symbol: "✓+", credit: 0.6};
    if (sameSide && dirRight && Math.abs(actMove) < Math.abs(predMove))
      return {cat: "undershoot", symbol: "✓-", credit: 0.5};
    if (!sameSide || (Math.abs(predMove) > flat &&
        Math.abs(actMove) > flat &&
        Math.sign(predMove) !== Math.sign(actMove)))
      return {cat: "wrong-direction", symbol: "✗", credit: 0};
    return {cat: "wrong-level", symbol: "✗", credit: 0.15};
  }
  function lpSwapCatStats(cats) {
    var keys = ["right", "overshoot", "undershoot",
      "wrong-direction", "wrong-level"];
    var counts = {}; keys.forEach(function (k) { counts[k] = 0; });
    var n = 0, credit = 0;
    (cats || []).forEach(function (c) {
      if (!c || !counts.hasOwnProperty(c.cat)) return;
      counts[c.cat]++; n++; credit += c.credit || 0;
    });
    var pct = {}; keys.forEach(function (k) {
      pct[k] = n ? Math.round(counts[k] / n * 100) : 0;
    });
    return {n: n, counts: counts, pct: pct,
      score: n ? +(credit / n).toFixed(3) : null,
      wrongButRight: counts.overshoot + counts.undershoot};
  }
  function lpSwapAggregate(list) {
    var xs = (list || []).filter(function (x) {
      return x && x.n >= 8 && x.mode;
    });
    if (!xs.length) return {n: 0, modes: {}, shiftDist: {},
      avgRightAsIs: null, avgRightShifted: null, avgRightSwapped: null,
      avgWrongAsIs: null, modalShift: null, modalShare: 0,
      timingShare: 0, msg: "No graded forecasts analyzed yet."};
    var modes = {}, shiftDist = {};
    var sum = function (k) {
      return xs.reduce(function (a, x) { return a + (x[k] || 0); }, 0) / xs.length;
    };
    xs.forEach(function (x) {
      modes[x.mode] = (modes[x.mode] || 0) + 1;
      shiftDist[x.bestShift] = (shiftDist[x.bestShift] || 0) + 1;
    });
    var timing = xs.filter(function (x) { return x.mode === "timing"; });
    var modalShift = null, modalCount = 0;
    Object.keys(shiftDist).forEach(function (s) {
      var v = +s;
      if (v !== 0 && shiftDist[s] > modalCount) {
        modalCount = shiftDist[s]; modalShift = v;
      }
    });
    var agg = {n: xs.length, modes: modes, shiftDist: shiftDist,
      avgRightAsIs: +sum("rightAsIs").toFixed(2),
      avgRightShifted: +sum("rightShifted").toFixed(2),
      avgRightSwapped: +sum("rightSwapped").toFixed(2),
      avgWrongAsIs: +sum("wrongAsIs").toFixed(2),
      avgWrongShifted: +sum("wrongShifted").toFixed(2),
      avgWrongSwapped: +sum("wrongSwapped").toFixed(2),
      modalShift: modalShift,
      modalCount: modalCount,
      modalShare: modalShift == null ? 0 : modalCount / xs.length,
      timingCount: timing.length,
      timingShare: timing.length / xs.length,
      modalTimingShare: timing.length && modalShift != null
        ? timing.filter(function (x) { return x.bestShift === modalShift; })
            .length / timing.length : 0};
    agg.modePct = {};
    Object.keys(modes).forEach(function (m) {
      agg.modePct[m] = Math.round(modes[m] / xs.length * 100);
    });
    var allCats = {right: 0, overshoot: 0, undershoot: 0,
      "wrong-direction": 0, "wrong-level": 0};
    var catN = 0;
    xs.forEach(function (x) {
      if (!x.cats || !x.cats.counts) return;
      Object.keys(allCats).forEach(function (k) {
        allCats[k] += x.cats.counts[k] || 0;
      });
      catN += x.cats.n || 0;
    });
    agg.cats = {n: catN, counts: allCats, pct: {}};
    Object.keys(allCats).forEach(function (k) {
      agg.cats.pct[k] = catN ? Math.round(allCats[k] / catN * 100) : 0;
    });
    agg.cats.wrongButRight = allCats.overshoot + allCats.undershoot;
    agg.msg = agg.n + " graded forecasts: avg right " + agg.avgRightAsIs +
      " as-is → " + agg.avgRightShifted + " shifted → " +
      agg.avgRightSwapped + " swapped (of ~15). Failures: " +
      Object.keys(modes).sort(function (a, b) { return modes[b] - modes[a]; })
        .map(function (m) { return m + " " + agg.modePct[m] + "%"; })
        .join(" · ") + "." + (catN
          ? " Candles: ✓ " + agg.cats.pct.right + "% · ✓+ overshoot " +
            agg.cats.pct.overshoot + "% · ✓- undershoot " +
            agg.cats.pct.undershoot + "% · ✗ wrong-dir " +
            agg.cats.pct["wrong-direction"] + "% · ✗ wrong-level " +
            agg.cats.pct["wrong-level"] + "%."
          : "");
    return agg;
  }
  // Timing gate: proven only with >=30 graded, a consistent modal lag
  // (timing is the majority failure mode, same shift in >=60% of
  // timing failures and >=40% of all graded),
  // and a real average gain from shifting. Lag capped at +-3m.
  function lpSwapGate(agg) {
    agg = agg || {n: 0};
    var lag = agg.modalShift == null ? 0
      : lpLearnClamp(agg.modalShift, -3, 3);
    var gain = agg.avgRightShifted != null && agg.avgRightAsIs != null
      ? agg.avgRightShifted - agg.avgRightAsIs : 0;
    var proven = agg.n >= 30 && lag !== 0 &&
      agg.timingShare > 0.5 &&
      agg.modalTimingShare >= 0.6 && agg.modalShare >= 0.4 &&
      gain >= 1;
    var state = agg.n < 30 ? "Learning" : proven ? "Proven" : "Watching";
    return {state: state, n: agg.n, lag: proven ? lag : 0,
      candidateLag: lag, gain: +gain.toFixed(2),
      msg: state === "Proven"
        ? "Timing lag proven: forecast runs " + Math.abs(lag) +
          "m " + (lag > 0 ? "early" : "late") + " in " +
          Math.round(agg.modalShare * 100) + "% of " + agg.n +
          " graded forecasts. Correction shifts the future curve " +
          (lag > 0 ? "later" : "earlier") + " by " + Math.abs(lag) +
          "m — only if you turn the toggle on."
        : state === "Learning"
          ? "Timing check learning: " + agg.n + "/30 graded forecasts " +
            "before a lag can be proven. Shadow only — nothing changes."
          : "No consistent timing lag proven yet (" + agg.n +
            " graded, modal shift " +
            (agg.modalShift == null ? "none" :
              (agg.modalShift > 0 ? "+" : "") + agg.modalShift + "m in " +
              Math.round(agg.modalShare * 100) + "%") +
            "). Shadow only — nothing changes."};
  }
  /* lp-learning-pure:end */

  // ---- state ------------------------------------------------------------
  var KEY = "lp_learning_v1";
  function loadState() {
    try {
      var s = JSON.parse(localStorage.getItem(KEY) || "null");
      if (s && typeof s === "object") return s;
    } catch (e) {}
    return {lastRun: 0, calibration: null, prevCalibration: null,
      calVersion: 0, eventGates: {}, report: null, history: [],
      trustHist: [], curve: "accuracy", timing: null, calHyst: {streak: 0, everRejected: false},
      prevTiming: null, timingVersion: 0, swapGate: null};
  }
  var state = (typeof localStorage !== "undefined") ? loadState()
    : {lastRun: 0, calibration: null, prevCalibration: null, calVersion: 0,
       eventGates: {}, report: null, history: [], trustHist: [],
       curve: "accuracy", timing: null, prevTiming: null,
       timingVersion: 0, swapGate: null};
  function saveState() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    try {
      if (typeof window !== "undefined" && window.__lpNativeWindowsChanged)
        window.__lpNativeWindowsChanged();
    } catch (e) {}
  }
  function watchdogFlag(id, msg, sev) {
    try {
      var log = JSON.parse(localStorage.getItem("lp_watchdog_log_v1") || "[]");
      var day = Math.floor(Date.now() / 86400000);
      if (log.some(function (x) { return x.id === id && x.day === day; })) return;
      log.push({id: id, day: day, at: Math.round(Date.now() / 1000),
        sev: sev || "warn", msg: String(msg).slice(0, 180), count: 1});
      localStorage.setItem("lp_watchdog_log_v1",
        JSON.stringify(log.slice(-200)));
    } catch (e) {}
  }
  function data() {
    try {
      return (typeof window !== "undefined" && window.__lpLearningData)
        ? window.__lpLearningData() : null;
    } catch (e) { return null; }
  }

  // Candle swap analyses from app-supplied graded forecasts (bounded).
  function swapAnalyses(d) {
    var rows = (d && d.candleForecasts) || [];
    return rows.slice(-128).map(function (r) {
      if (!r) return null;
      var a = null;
      try {
        a = lpSwapAnalyze(r.forecast, r.actual,
          {tolerances: r.tolerances, anchor: r.anchor,
           strike: r.strike});
      } catch (e) {}
      if (!a) return null;
      a.for = r.for; a.partial = !!r.partial;
      return a;
    }).filter(Boolean);
  }
  function rollbackTiming() {
    if (!state.timing && !state.prevTiming) return false;
    var cur = state.timing;
    state.timing = state.prevTiming || null;
    state.prevTiming = cur || null;
    state.report = {at: Math.round(Date.now() / 1000), lines: [
      state.timing && state.timing.lag
        ? "Timing correction rolled back to v" + state.timing.version +
          " (lag " + state.timing.lag + "m)."
        : "Timing correction removed — forecast curve unshifted."]};
    saveState(); render();
    return true;
  }
  // ---- core run -----------------------------------------------------------
  function runLearning(force) {
    var now = Math.round(Date.now() / 1000);
    var d = data();
    if (!d) return {status: "no-data"};
    if (!lpLearnDue(state.lastRun, now, force))
      return {status: "not-due", lastRun: state.lastRun};
    if (d.realOpen) {
      state.report = {at: now, paused: true,
        lines: ["Learning paused: real-money position open — " +
          "no changes made. It will run after the position closes."]};
      saveState(); render();
      return {status: "paused-real-open"};
    }
    var lines = [], changed = [];
    try {
      // 1) Local model calibration
      var ev = lpLearnEvalCalibration(d.localGraded || []);
      var gateN = d.gateN != null ? d.gateN
        : Math.min((d.localGraded || []).length, 100);
      if (ev.status === "not-enough") {
        lines.push("Local calibration: " + ev.msg + ". Gate " + gateN +
          "/100 — about " + Math.max(0, 50 - ev.n) +
          " more graded windows to calibration review (recording " +
          "overnight adds roughly 30-40/night).");
      } else if (ev.status === "apply" &&
          lpLearnCalDecision(ev, {applied: !!state.calibration,
            streak: (state.calHyst || {}).streak || 0,
            everRejected: !!(state.calHyst || {}).everRejected}).action === "hold-rejected") {
        var hd = lpLearnCalDecision(ev, {applied: !!state.calibration,
          streak: (state.calHyst || {}).streak || 0,
          everRejected: !!(state.calHyst || {}).everRejected});
        state.calHyst = {streak: hd.streak, everRejected: true};
        lines.push("Local calibration: " + ev.msg + " — " + hd.reason +
          ". Raw probabilities shown until evidence persists.");
      } else if (ev.status === "apply") {
        state.calHyst = {streak: 0, everRejected: !!(state.calHyst || {}).everRejected};
        var cur = state.calibration;
        var same = cur && Math.abs(cur.a - ev.cal.a) < 0.01 &&
          Math.abs(cur.b - ev.cal.b) < 0.01;
        if (!same) {
          state.prevCalibration = cur || null;
          state.calVersion = (state.calVersion || 0) + 1;
          state.calibration = {a: ev.cal.a, b: ev.cal.b,
            version: state.calVersion, appliedAt: now,
            metrics: {raw: ev.raw, cal: ev.calMetrics, n: ev.n}};
          changed.push("calibration v" + state.calVersion + " applied");
        }
        lines.push("Local calibration: " + ev.msg +
          " (a=" + ev.cal.a + ", b=" + ev.cal.b + ", v" +
          state.calVersion + "). Displayed probability is calibrated; " +
          "grading and the 100-window gate still use raw.");
      } else {
        lines.push("Local calibration: " + ev.msg + ".");
        var rd = lpLearnCalDecision(ev, {applied: !!state.calibration,
          streak: (state.calHyst || {}).streak || 0,
          everRejected: !!(state.calHyst || {}).everRejected});
        if (state.calibration && rd.action === "hold-applied") {
          state.calHyst = {streak: rd.streak, everRejected: true};
          lines.push("Keeping calibration v" + state.calVersion + " — " +
            rd.reason + ". Rollback stays available.");
        } else if (state.calibration) {
          state.prevCalibration = state.calibration;
          state.calibration = null;
          state.calHyst = {streak: 0, everRejected: true};
          changed.push("calibration rolled back (no longer beats raw)");
          lines.push("Previous calibration removed — raw probabilities shown.");
        } else {
          state.calHyst = {streak: 0, everRejected: true};
        }
      }
      // 2) Graph event gates
      var gates = {};
      (d.eventStats || []).forEach(function (s) {
        var g = lpLearnEventGate(s);
        gates[g.type] = g;
      });
      var prevGates = state.eventGates || {};
      Object.keys(gates).forEach(function (t) {
        if (prevGates[t] && prevGates[t].state !== gates[t].state)
          changed.push(gates[t].label + " gate " + prevGates[t].state +
            " → " + gates[t].state);
      });
      state.eventGates = gates;
      var gateList = Object.keys(gates).map(function (t) { return gates[t]; })
        .sort(function (a, b) { return b.graded - a.graded; });
      if (gateList.length) {
        lines.push("Graph event gates: " + gateList.slice(0, 6).map(function (g) {
          return g.label + " " + g.state + " (n=" + g.graded +
            (g.edge != null ? ", edge " + (g.edge >= 0 ? "+" : "") +
              "$" + g.edge.toFixed(3) : "") + ")";
        }).join(" · ") + ". Proven events only affect trades if you " +
          "turn on the event-signal toggle (default off).");
      } else {
        lines.push("Graph event gates: no graded events yet — Learning. " +
          "Common types need roughly 1-3 weeks of recording to reach " +
          "the 100-graded Proven bar.");
      }
      // 3) Forecast learner audit
      var audit = lpLearnForecastAudit(d.forecastCal || {});
      lines.push(audit.msg + ".");
      if (audit.runaway)
        watchdogFlag("learning-forecast-runaway", audit.msg, "critical");
      // 4) Candle swap / timing-offset check (shadow-first)
      var swaps = swapAnalyses(d).filter(function (x) { return !x.partial; });
      var swapAgg = lpSwapAggregate(swaps);
      var swapGate = lpSwapGate(swapAgg);
      state.swapGate = swapGate;
      if (swapAgg.n) lines.push("Candle swap check: " + swapAgg.msg);
      lines.push(swapGate.msg);
      if (swapGate.state === "Proven") {
        var curT = state.timing;
        if (!curT || curT.lag !== swapGate.lag) {
          state.prevTiming = curT || null;
          state.timingVersion = (state.timingVersion || 0) + 1;
          state.timing = {lag: swapGate.lag,
            version: state.timingVersion, provenAt: now,
            n: swapAgg.n, modalShare: swapAgg.modalShare};
          changed.push("timing lag " + swapGate.lag +
            "m proven (v" + state.timingVersion +
            ", toggle still controls applying it)");
        }
      } else if (state.timing && state.timing.lag) {
        // Lag no longer proven on fresh data: stop applying, keep record.
        state.prevTiming = state.timing;
        state.timing = null;
        changed.push("timing correction withdrawn (lag no longer proven)");
        lines.push("Previous timing correction withdrawn — fresh graded " +
          "forecasts no longer prove the lag.");
      }
      // 4b) Dynamic forecast graded-by-horizon (v64, shadow-first)
      if (d.dynamicGate) lines.push(d.dynamicGate.msg + ".");
      if (d.dynamicStats && d.dynamicStats.n) {
        var ds = d.dynamicStats;
        lines.push("Dynamic forecast accuracy: " + ds.n + " graded versions / " +
          ds.windows + " windows · direction " +
          (ds.dirAcc != null ? Math.round(ds.dirAcc * 100) + "%" : "—") +
          " · end MAE " + (ds.endMaePct != null ? ds.endMaePct.toFixed(2) + "%" : "—") +
          (ds.smallSample ? " (small sample)" : "") + ".");
      }
      // 5) Trust history for the accuracy curve
      if (d.forecastCal && d.forecastCal.trust != null) {
        state.trustHist = (state.trustHist || []).concat(
          [{t: now, trust: d.forecastCal.trust}]).slice(-120);
      }
      // 6) Next milestone
      var next = ev.n < 50
        ? "Next milestone: calibration review at 50 graded windows (" +
          Math.max(0, 50 - ev.n) + " to go), gate unlock review at 100."
        : "Next milestone: local gate " + gateN + "/100" +
          (gateN < 100 ? " (" + (100 - gateN) + " to go)" : "") +
          "; event Proven bar is 100 graded per type.";
      lines.push(next);
      state.lastRun = now;
      state.report = {at: now, lines: lines, changed: changed,
        counts: {localGraded: (d.localGraded || []).length,
          windows: d.windows || null,
          events: (d.eventStats || []).reduce(function (a, s) {
            return a + (s.graded || 0); }, 0)}};
      state.history = (state.history || []).concat(
        [{at: now, changed: changed}]).slice(-30);
      saveState(); render();
      return {status: "ran", changed: changed, lines: lines};
    } catch (e) {
      watchdogFlag("learning-error",
        "Learning loop error: " + ((e && e.message) || e), "warn");
      state.report = {at: now, lines: ["Learning loop hit an error (" +
        ((e && e.message) || "unknown") + ") — nothing was changed."]};
      saveState(); render();
      return {status: "error", error: String((e && e.message) || e)};
    }
  }
  function rollbackCalibration() {
    if (!state.calibration && !state.prevCalibration) return false;
    var cur = state.calibration;
    state.calibration = state.prevCalibration || null;
    state.prevCalibration = cur || null;
    state.report = {at: Math.round(Date.now() / 1000), lines: [
      state.calibration
        ? "Calibration rolled back to v" + state.calibration.version + "."
        : "Calibration removed — raw local probabilities shown."]};
    saveState(); render();
    return true;
  }
  function reportText() {
    var r = state.report;
    var head = "Livepred learning report — " +
      (r ? new Date(r.at * 1000).toLocaleString() : "never run");
    var lines = r && r.lines ? r.lines : ["Learning loop has not run yet."];
    return [head].concat(lines.map(function (l) { return "• " + l; }))
      .join("\n");
  }
  function morningLine() {
    var r = state.report;
    if (!r || !r.lines || !r.lines.length) return null;
    return "Learning: " + (r.changed && r.changed.length
      ? r.changed.join("; ") : "no changes") + " · " + r.lines[0];
  }

  // ---- curves (SVG, theme-aware via currentColor/CSS vars) ---------------
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
        "'": "&#39;"}[c];
    });
  }
  function svgWrap(inner, label) {
    return '<svg viewBox="0 0 320 150" style="width:100%;height:auto;display:block" ' +
      'role="img" aria-label="' + esc(label) + '">' + inner + "</svg>";
  }
  function axes(xLab, yLab) {
    return '<line x1="34" y1="8" x2="34" y2="126" stroke="var(--line)"/>' +
      '<line x1="34" y1="126" x2="312" y2="126" stroke="var(--line)"/>' +
      '<text x="34" y="142" font-size="9" fill="var(--mut)">' + esc(xLab) + "</text>" +
      '<text x="2" y="14" font-size="9" fill="var(--mut)">' + esc(yLab) + "</text>";
  }
  function poly(pts, color, dash) {
    if (!pts || pts.length < 2) return "";
    return '<polyline fill="none" stroke="' + color + '" stroke-width="2" ' +
      (dash ? 'stroke-dasharray="4 3" ' : "") + 'points="' +
      pts.map(function (p) { return p[0].toFixed(1) + "," + p[1].toFixed(1); })
        .join(" ") + '"/>';
  }
  function accCurveSvg(d) {
    var c = lpLearnAccCurve(d.localGraded || [], state.trustHist);
    if (c.total < 5)
      return '<div class="tiny">Accuracy curve needs 5+ graded windows ' +
        "(now " + c.total + "). Keep recording — it fills in nightly.</div>";
    var maxI = Math.max(c.total, 20);
    function map(series) {
      return series.map(function (p) {
        return [34 + (p.i / maxI) * 278, 126 - lpLearnClamp(p.acc, 0, 1) * 118];
      });
    }
    var shade = c.smallSample
      ? '<rect x="34" y="8" width="' + (278 * Math.min(1, 20 / maxI)) +
        '" height="118" fill="var(--accent)" opacity="0.08"/>' +
        '<text x="38" y="20" font-size="9" fill="var(--mut)">small sample</text>'
      : "";
    var y50 = 126 - 0.5 * 118;
    return svgWrap(shade + axes("graded windows →", "accuracy") +
      '<line x1="34" y1="' + y50 + '" x2="312" y2="' + y50 +
      '" stroke="var(--mut)" stroke-dasharray="3 4" opacity="0.6"/>' +
      poly(map(c.quote), "var(--mut)", true) +
      poly(map(c.model), "var(--accent)", false) +
      poly(map(c.local), "var(--up)", false) +
      poly(map(c.trust), "#b388ff", true),
      "Rolling direction accuracy curve") +
      '<div class="tiny"><span style="color:var(--up)">— local</span> · ' +
      '<span style="color:var(--accent)">— main model</span> · ' +
      '<span style="color:var(--mut)">- - quote</span> · ' +
      '<span style="color:#b388ff">- - forecast trust</span> · ' +
      "rolling last 20 graded" +
      (c.smallSample ? " · shaded = small sample" : "") + "</div>";
  }
  function calibCurveSvg(d) {
    var c = lpLearnCalibCurve(d.localGraded || [], state.calibration);
    if (c.total < 10)
      return '<div class="tiny">Calibration curve needs 10+ graded windows ' +
        "(now " + c.total + "). Buckets fill as the local model grades.</div>";
    function pts(buckets) {
      return buckets.filter(function (b) { return b.n > 0; }).map(function (b) {
        return [34 + ((b.conf - 50) / 50) * 278,
                126 - lpLearnClamp(b.hitRate / 100, 0, 1) * 118, b];
      });
    }
    function dots(list, color) {
      return list.map(function (p) {
        return '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) +
          '" r="' + Math.min(7, 3 + Math.sqrt(p[2].n)) + '" fill="' + color +
          '" opacity="0.85"><title>' + p[2].lo + "-" + p[2].hi + "% · n=" +
          p[2].n + " · hit " + Math.round(p[2].hitRate) + "%</title></circle>" +
          '<text x="' + p[0].toFixed(1) + '" y="' + (p[1] - 9).toFixed(1) +
          '" font-size="8" text-anchor="middle" fill="var(--mut)">n=' +
          p[2].n + "</text>";
      }).join("");
    }
    var diag = '<line x1="34" y1="' + (126 - 0.5 * 118) + '" x2="312" y2="' +
      (126 - 118) + '" stroke="var(--mut)" stroke-dasharray="3 4"/>';
    return svgWrap(axes("predicted confidence →", "actual hit %") + diag +
      poly(pts(c.raw), "var(--accent)", false) + dots(pts(c.raw), "var(--accent)") +
      (c.cal ? poly(pts(c.cal), "var(--up)", false) +
        dots(pts(c.cal), "var(--up)") : ""),
      "Calibration curve") +
      '<div class="tiny">Diagonal = perfect calibration · ' +
      '<span style="color:var(--accent)">— raw</span>' +
      (c.cal ? ' · <span style="color:var(--up)">— calibrated</span>'
        : " · no calibration applied yet") +
      " · dot size = bucket count</div>";
  }
  function eventCurveSvg(d) {
    var curves = lpLearnEventCurve(d.allEvents || []);
    if (!curves.length)
      return '<div class="tiny">Event curve needs graded graph events — ' +
        "they accumulate as windows close and backfill.</div>";
    var maxI = Math.max.apply(null, curves.map(function (c) { return c.n; })
      .concat([100]));
    var colors = ["var(--up)", "var(--accent)", "#b388ff"];
    var inner = axes("graded events →", "reversal held %");
    [30, 100].forEach(function (th) {
      if (th > maxI) return;
      var x = 34 + (th / maxI) * 278;
      inner += '<line x1="' + x + '" y1="8" x2="' + x + '" y2="126" ' +
        'stroke="var(--mut)" stroke-dasharray="3 4" opacity="0.6"/>' +
        '<text x="' + (x + 2) + '" y="16" font-size="8" fill="var(--mut)">' +
        (th === 30 ? "Watching 30" : "Proven bar 100") + "</text>";
    });
    var y50 = 126 - 0.5 * 118;
    inner += '<line x1="34" y1="' + y50 + '" x2="312" y2="' + y50 +
      '" stroke="var(--mut)" stroke-dasharray="3 4" opacity="0.6"/>';
    curves.forEach(function (c, ci) {
      inner += poly(c.pts.filter(function (p) { return p.holdPct != null; })
        .map(function (p) {
          return [34 + (p.i / maxI) * 278,
                  126 - lpLearnClamp(p.holdPct / 100, 0, 1) * 118];
        }), colors[ci % colors.length], false);
    });
    var legend = curves.map(function (c, ci) {
      var last = c.pts[c.pts.length - 1];
      return '<span style="color:' + colors[ci % colors.length] + '">— ' +
        esc(c.type) + "</span> n=" + c.n + " · fade $" +
        last.fade.toFixed(3) + " / follow $" + last.follow.toFixed(3);
    }).join(" · ");
    return svgWrap(inner, "Event reversal-hold learning curve") +
      '<div class="tiny">' + legend +
      " · cumulative shadow P&L/contract after costs</div>";
  }

  // ---- UI ------------------------------------------------------------------
  function render(force) {
    if (typeof document === "undefined" || document.hidden) return;
    var body = document.getElementById("learnBody");
    if (!body) return;
    // v90: tick + chip/sub stay live while collapsed; only body paint gates.
    if (window.__lpTicks) {
      var _t = window.__lpTicks.learning ||
        (window.__lpTicks.learning = {count: 0, lastAt: 0, err: ""});
      _t.count++; _t.lastAt = Math.floor(Date.now() / 1000);
    }
    var _chip0 = document.getElementById("learnChip");
    if (_chip0 && state.calibration)
      _chip0.textContent = "calibrated v" + state.calibration.version;
    else if (_chip0) _chip0.textContent = state.report ? "learning" : "not run yet";
    if (!force && window.__lpPerf && window.__lpPerf.visible &&
        !window.__lpPerf.visible("learnCard")) return;
    var d = data() || {};
    var r = state.report;
    var chip = document.getElementById("learnChip");
    if (chip) chip.textContent = state.calibration
      ? "calibrated v" + state.calibration.version
      : (r ? "learning" : "not run yet");
    var sub = document.getElementById("learnSub");
    if (sub) sub.textContent = "Calibration · event gates · forecast audit" +
      (state.lastRun ? " · last run " +
        new Date(state.lastRun * 1000).toLocaleString() : "");
    var curve = state.curve || "accuracy";
    var curveHtml = curve === "calibration" ? calibCurveSvg(d)
      : curve === "events" ? eventCurveSvg(d) : accCurveSvg(d);
    var btn = function (id, label, active) {
      return '<button type="button" class="chip' + (active ? " g" : "") +
        '" id="' + id + '">' + label + "</button>";
    };
    var swapsAll = swapAnalyses(d);
    var swapsFull = swapsAll.filter(function (x) { return !x.partial; });
    var swapAgg2 = lpSwapAggregate(swapsFull);
    var swapGate2 = lpSwapGate(swapAgg2);
    var lastSwap = swapsAll.length ? swapsAll[swapsAll.length - 1] : null;
    function swapBar(label, right, n, color) {
      var pct = n ? Math.round(right / n * 100) : 0;
      return '<div style="display:flex;align-items:center;gap:6px;margin:2px 0">' +
        '<span style="width:74px" class="tiny">' + label + "</span>" +
        '<span style="flex:1;height:10px;background:var(--line);border-radius:5px;overflow:hidden">' +
        '<i style="display:block;height:100%;width:' + pct +
        "%;background:" + color + '"></i></span>' +
        '<span class="tiny">' + right + "/" + n + " right</span></div>";
    }
    var swapHtml = '<div class="tsec" style="margin-top:10px">Candle swap check</div>';
    if (lastSwap) {
      swapHtml += '<div class="tiny" style="line-height:1.6">' +
        '<span class="chip ' + (lastSwap.mode === "right" ? "g" :
          lastSwap.mode === "timing" ? "a" : "r") + '">' +
        esc(lastSwap.modeLabel) + "</span> " + esc(lastSwap.msg) +
        (lastSwap.shapeCorr != null ? " Shape correlation at best shift " +
          lastSwap.shapeCorr + "." : "") +
        (lastSwap.cats && lastSwap.cats.n
          ? " Candles: ✓ " + lastSwap.cats.counts.right +
            " · ✓+ " + lastSwap.cats.counts.overshoot +
            " · ✓- " + lastSwap.cats.counts.undershoot +
            " · ✗ dir " + lastSwap.cats.counts["wrong-direction"] +
            " · ✗ level " + lastSwap.cats.counts["wrong-level"] + "."
          : "") +
        (lastSwap.rescued && lastSwap.rescued.length
          ? " Rescued by swapping: " + lastSwap.rescued.map(function (r) {
              return "M" + r.fMin + "→M" + r.aMin;
            }).join(", ") + "."
          : "") + "</div>" +
        swapBar("As-is", lastSwap.rightAsIs, lastSwap.n, "var(--accent)") +
        swapBar("Shifted " + (lastSwap.bestShift > 0 ? "+" : "") +
          lastSwap.bestShift + "m", lastSwap.rightShifted,
          lastSwap.shiftedN, "var(--up)") +
        swapBar("Swapped", lastSwap.rightSwapped, lastSwap.n, "#b388ff");
    } else {
      swapHtml += '<div class="tiny">No graded forecast with a full ' +
        "minute path yet — the swap check starts after the first " +
        "forecast closes and grades.</div>";
    }
    if (swapAgg2.n) {
      swapHtml += '<details class="lp-details"><summary>Swap details</summary>' +
        '<div class="tiny" style="line-height:1.6;margin-top:4px">' +
        esc(swapAgg2.msg) + "<br>Best-shift distribution: " +
        Object.keys(swapAgg2.shiftDist).sort(function (a, b) {
          return (+a) - (+b);
        }).map(function (k) {
          return (k > 0 ? "+" : "") + k + "m×" + swapAgg2.shiftDist[k];
        }).join(" · ") + "<br>" + esc(swapGate2.msg) + "</div></details>";
    }
    swapHtml +=
      '<label class="srow" style="margin-top:6px"><span>Timing correction' +
      "<small>Only after a lag is Proven (30+ graded, consistent shift) " +
      "does this shift the future forecast curve by the learned lag " +
      "(max ±3m). Default off; shadow report runs either way.</small></span>" +
      '<input type="checkbox" class="sw" id="learnTimingCorrection"' +
      (d.timingCorrectionOn ? " checked" : "") + "></label>" +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">' +
      '<button type="button" class="btn-sec" id="learnTimingRollback">' +
      "Rollback timing correction</button></div>";
    var html =
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">' +
      btn("learnCurveAcc", "Accuracy curve", curve === "accuracy") +
      btn("learnCurveCal", "Calibration curve", curve === "calibration") +
      btn("learnCurveEv", "Event curve", curve === "events") + "</div>" +
      curveHtml +
      '<div class="tiny" style="line-height:1.7;margin-top:8px">' +
      (r && r.lines ? r.lines.slice(0, 3).map(function (l) {
        return "• " + esc(l);
      }).join("<br>") +
        (r.lines.length > 3
          ? '<details class="lp-details"><summary>Full learning report (' +
            r.lines.length + ' lines)</summary><div class="tiny">' +
            r.lines.slice(3).map(function (l) {
              return "• " + esc(l);
            }).join("<br>") + "</div></details>"
          : "")
        : "Learning loop has not run yet — it runs on " +
        "launch, then daily. Calibration review at 50 graded windows; " +
        "event Proven bar at 100 graded per type.") + "</div>" +
      swapHtml +
      '<label class="srow" style="margin-top:8px"><span>Proven event signal' +
      "<small>Only Proven graph events nudge Call Maker/auto edge " +
      "(max +2¢). Caps and min edge unchanged. Default off.</small></span>" +
      '<input type="checkbox" class="sw" id="learnEventSignal"' +
      (d.eventSignalOn ? " checked" : "") + "></label>" +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">' +
      '<button type="button" class="btn-sec" id="learnRun">Run learning now</button>' +
      '<button type="button" class="btn-sec" id="learnRollback">Rollback calibration</button>' +
      '<button type="button" class="btn-sec" id="learnCopy">Copy learning report</button>' +
      "</div>";
    if (window.__lpPerf && window.__lpPerf.setHtml) {
      if (!window.__lpPerf.setHtml(body, html)) return;
    } else body.innerHTML = html;
    [["learnCurveAcc", "accuracy"], ["learnCurveCal", "calibration"],
     ["learnCurveEv", "events"]].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) el.onclick = function () {
        state.curve = pair[1]; saveState(); render();
      };
    });
    var run = document.getElementById("learnRun");
    if (run) run.onclick = function () { runLearning(true); };
    var rb = document.getElementById("learnRollback");
    if (rb) rb.onclick = function () {
      if (!rollbackCalibration() && window.__lpToast)
        window.__lpToast("No calibration to roll back");
    };
    var cp = document.getElementById("learnCopy");
    if (cp) cp.onclick = function () {
      var txt = reportText();
      if (navigator.clipboard && navigator.clipboard.writeText)
        navigator.clipboard.writeText(txt).then(function () {
          if (window.__lpToast) window.__lpToast("Learning report copied");
        }).catch(function () {});
    };
    var tt = document.getElementById("learnTimingCorrection");
    if (tt) tt.onchange = function () {
      try {
        if (window.__lpSetLearnPref)
          window.__lpSetLearnPref("learnTimingCorrection", tt.checked);
      } catch (e) {}
    };
    var trb = document.getElementById("learnTimingRollback");
    if (trb) trb.onclick = function () {
      if (!rollbackTiming() && window.__lpToast)
        window.__lpToast("No timing correction to roll back");
    };
    var tg = document.getElementById("learnEventSignal");
    if (tg) tg.onchange = function () {
      try {
        if (window.__lpSetLearnPref)
          window.__lpSetLearnPref("learnEventSignal", tg.checked);
      } catch (e) {}
    };
  }
  var running = false;
  function schedule(force) {
    if (running) return;
    running = true;
    // Bounded, off the critical path: never blocks UI/trading.
    setTimeout(function () {
      try { runLearning(!!force); } catch (e) {}
      running = false;
    }, force ? 50 : 6000);
  }
  if (typeof document !== "undefined") {
    schedule(false);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { schedule(false); render(); }
    });
    if (window.LP_CORE) {
      window.LP_CORE.scheduler.register("learning-audit",0,function(){schedule(true);},{manual:true,heavy:true});
      window.LP_CORE.scheduler.register("learning-render",30000,function(){render(false);},{heavy:true,priority:6});
    } else {
      setInterval(function () { schedule(false); }, 3600 * 1000);
      setInterval(function () { render(false); }, 30000);
    }
    setTimeout(function () { render(true); }, 2500);
  }
  var api = {
    run: runLearning, render: render, reportText: reportText,
    morningLine: morningLine, rollback: rollbackCalibration,
    calibration: function () { return state.calibration || null; },
    status: function () {
      return {lastRun: state.lastRun || 0,
        calibrated: !!state.calibration,
        calVersion: state.calVersion || 0,
        gates: state.eventGates || {},
        timing: state.timing || null,
        swapGate: state.swapGate || null,
        error: state.report && state.report.lines &&
          /error/i.test(state.report.lines[0] || "")
          ? state.report.lines[0] : null};
    },
    swapAnalyze: lpSwapAnalyze,
    swapAggregate: lpSwapAggregate,
    swapGate: lpSwapGate,
    timingLag: function () {
      return state.timing && state.timing.lag
        ? lpLearnClamp(state.timing.lag, -3, 3) : 0;
    },
    rollbackTiming: rollbackTiming,
    signal: function (liveTypes, toggleOn) {
      return lpLearnSignal(state.eventGates || {}, liveTypes, toggleOn);
    },
    exportData: function () {
      return JSON.parse(JSON.stringify({
        lastRun: state.lastRun, calibration: state.calibration,
        prevCalibration: state.prevCalibration,
        calVersion: state.calVersion, eventGates: state.eventGates,
        report: state.report, trustHist: state.trustHist,
        timing: state.timing, prevTiming: state.prevTiming,
        timingVersion: state.timingVersion, swapGate: state.swapGate, calHyst: state.calHyst || null}));
    },
    importData: function (s) {
      if (!s || typeof s !== "object") return false;
      // Newer learning state wins; never resurrect older calibration.
      if ((s.lastRun || 0) < (state.lastRun || 0)) return false;
      ["lastRun", "calibration", "prevCalibration", "calVersion",
       "eventGates", "report", "trustHist", "timing", "prevTiming",
       "timingVersion", "swapGate", "calHyst"].forEach(function (k) {
        if (s[k] !== undefined) state[k] = s[k];
      });
      saveState(); render();
      return true;
    },
    _pure: {fitPlatt: lpLearnFitPlatt, evalCalibration: lpLearnEvalCalibration,
      metrics: lpLearnMetrics, rows: lpLearnRows, applyCal: lpLearnApplyCal,
      eventGate: lpLearnEventGate, wilsonLo: lpLearnWilsonLo, calDecision: lpLearnCalDecision,
      forecastAudit: lpLearnForecastAudit, due: lpLearnDue,
      accCurve: lpLearnAccCurve, calibCurve: lpLearnCalibCurve,
      eventCurve: lpLearnEventCurve, signal: lpLearnSignal,
      swapAnalyze: lpSwapAnalyze, swapAggregate: lpSwapAggregate,
      swapGate: lpSwapGate, hungarian: lpSwapHungarian,
      swapCategory: lpSwapCategory, swapCatStats: lpSwapCatStats},
    _state: function () { return state; },
    _reset: function () {
      state = {lastRun: 0, calibration: null, prevCalibration: null,
        calVersion: 0, eventGates: {}, report: null, history: [],
        trustHist: [], curve: "accuracy", timing: null, calHyst: {streak: 0, everRejected: false},
        prevTiming: null, timingVersion: 0, swapGate: null};
      saveState();
    }
  };
  if (typeof window !== "undefined") {
    window.__lpLearning = api;
    window.__lpLearningCalibration = api.calibration;
    window.__lpLearningSignal = api.signal;
    window.__lpLearningExport = api.exportData;
    window.__lpLearningImport = api.importData;
    window.__lpLearningMorningLine = morningLine;
    window.__lpLearningStatus = api.status;
    window.__lpSwapAnalyze = lpSwapAnalyze;
    window.__lpTimingLag = api.timingLag;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
