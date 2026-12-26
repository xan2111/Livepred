// Livepred local model — SHADOW ONLY (v51; own GUI module v60). Implements
// hidden_files/model/MODEL-CONTRACT.md exactly: 33 features in contract
// order, node format [featureIdx,threshold,left,right,leafValue,
// missingGoLeft], leaf values already include learning-rate shrinkage
// (never multiply by learningRate), platt/isotonic calibration, quantile
// outputs are end-move fractions (end/price-1) sorted q10<=q50<=q90.
// Reads live state via window.__lpState() (set by app.js), shows a tile +
// chart end dot/band, records and grades its own predictions. It never
// influences trades, stakes, the forecast, or the model probability:
// blend weight is locked at 0 until the gate passes (beats current model
// AND Kalshi quote over the latest 100 graded windows), and even then it
// is capped at 0.25 and consumed nowhere in this build (shadow).
//
// Live notes: price = live price, minutes_left fractional, candle stats
// from completed 1m candles [t,open,close,high,low] (app.js S.candles).
// The app drops Coinbase volume, so vol_trend_5_60 / vol_ratio_last /
// log_vol_60m are unavailable live unless a candle carries volume at
// index 5; unavailable features substitute featureStats[name].median
// per contract (else NaN, relying on missingGoLeft).
(function () {
  "use strict";
  var STORE_KEY = "btc15_localmodel_v1";
  var MAX_GRADED = 400, MAX_SNAPS = 16, BLEND_CAP = 0.25;

  var FEATURES = ["dist_usd","dist_pct","dist_volnorm","minutes_left",
    "minutes_elapsed","ret_1m","ret_3m","ret_5m","ret_15m","ret_60m",
    "vol_15m","vol_60m","vol_ratio","range_pos_15m","range_pos_60m",
    "range_width_60m_pct","body_ratio","upper_wick_ratio",
    "lower_wick_ratio","body_signed_pct","vol_trend_5_60",
    "vol_ratio_last","log_vol_60m","tod_sin","tod_cos","dow_sin",
    "dow_cos","dist_traveled_pct","max_excursion_up_pct",
    "max_excursion_down_pct","time_above_frac","strike_crossings",
    "sigma_remaining_pct"];

  function fin(x, d) { x = +x; return isFinite(x) ? x : (d == null ? NaN : d); }
  function clamp(x, a, b) { return Math.min(b, Math.max(a, x)); }
  function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }
  // Customization (ST via __lpState/__lpSetLocalModelPref): sensitivity is
  // a logit temperature on the DISPLAYED probability only. Grading and the
  // shadow gate always use the raw calibrated pUp (honesty rule).
  function clampSens(x) { x = +x; return isFinite(x) ? clamp(x, 0.7, 1.4) : 1; }
  function clampCapPct(x) { x = +x; return isFinite(x) ? clamp(x, 0, 50) : 25; }
  function clampMinConf(x) { x = +x; return isFinite(x) ? clamp(x, 50, 95) : 60; }
  function adjustP(p, sens) {
    p = clamp(+p, 1e-6, 1 - 1e-6);
    return sigmoid(Math.log(p / (1 - p)) * clampSens(sens));
  }
  function prefs(st) {
    st = st || {};
    return {enabled: st.enabled !== false, overlay: st.overlay !== false,
      sensitivity: clampSens(st.sensitivity == null ? 1 : st.sensitivity),
      blendCapPct: clampCapPct(st.blendCapPct == null ? 25 : st.blendCapPct),
      minConf: clampMinConf(st.minConf == null ? 60 : st.minConf)};
  }

  // ---- feature builder (contract definitions) --------------------------
  // state: {price, strike, open, close, now, candles, quoteUp, modelP}
  // Unavailable features are NaN here; predict() substitutes medians.
  function buildFeatures(st) {
    st = st || {};
    var price = fin(st.price), strike = fin(st.strike), now = fin(st.now);
    var open = fin(st.open), close = fin(st.close);
    var candles = (st.candles || []).filter(function (c) {
      return Array.isArray(c) && c.length >= 5 &&
        c.slice(0, 5).every(function (v) { return isFinite(v); });
    }).slice().sort(function (a, b) { return a[0] - b[0]; });
    var closed = candles.filter(function (c) { return c[0] + 60 <= now; });
    var minsLeft = isFinite(close) && isFinite(now)
      ? clamp((close - now) / 60, 0, 15) : NaN;
    var minsElapsed = isFinite(open) && isFinite(now)
      ? clamp((now - open) / 60, 0, 15) : NaN;

    // Boundary price N minutes ago: close of the candle ending then
    // (latest completed candle ending at/before now-60N, 30s tolerance
    // for live mid-minute use; stale gaps >150s count as unavailable).
    function priceAgo(mins) {
      var target = now - mins * 60, best = null;
      for (var i = 0; i < closed.length; i++) {
        if (closed[i][0] + 60 <= target + 30) best = closed[i]; else break;
      }
      if (!best || target - (best[0] + 60) > 150) return NaN;
      return best[2];
    }
    function ret(mins) {
      var c = priceAgo(mins);
      return c > 0 && price > 0 ? Math.log(price / c) : NaN;
    }
    // Population stdev of the last `mins` one-minute log returns between
    // consecutive completed closes (available returns if history is short).
    function vol(mins) {
      var cs = closed.slice(-(mins + 1)), rs = [];
      for (var i = 1; i < cs.length; i++)
        if (cs[i][2] > 0 && cs[i - 1][2] > 0 &&
            cs[i][0] - cs[i - 1][0] <= 90)
          rs.push(Math.log(cs[i][2] / cs[i - 1][2]));
      rs = rs.slice(-mins);
      if (rs.length < 3) return NaN;
      var m = rs.reduce(function (a, b) { return a + b; }, 0) / rs.length;
      return Math.sqrt(rs.reduce(function (a, b) {
        return a + (b - m) * (b - m); }, 0) / rs.length);
    }
    function rangeStats(mins) {
      var cs = closed.slice(-mins);
      if (!cs.length) return {pos: NaN, hi: NaN, lo: NaN};
      var hi = Math.max.apply(null, cs.map(function (c) { return c[3]; }));
      var lo = Math.min.apply(null, cs.map(function (c) { return c[4]; }));
      return {hi: hi, lo: lo,
        pos: hi > lo && price > 0 ? (price - lo) / (hi - lo) : 0.5};
    }
    var vol15 = vol(15), vol60 = vol(60);
    var sigma1m = isFinite(vol60) && vol60 > 0 ? vol60
      : (isFinite(vol15) && vol15 > 0 ? vol15 : 1e-4);
    var sigmaRem = isFinite(minsLeft) ? sigma1m * Math.sqrt(minsLeft) : NaN;
    var distPct = price > 0 && strike > 0 ? price / strike - 1 : NaN;
    var r15 = rangeStats(15), r60 = rangeStats(60);

    var last = closed.length ? closed[closed.length - 1] : null;
    var bodyRatio = NaN, upWick = NaN, loWick = NaN, bodySigned = NaN;
    if (last) {
      var rng = last[3] - last[4];
      if (rng > 0) {
        bodyRatio = Math.abs(last[2] - last[1]) / rng;
        upWick = (last[3] - Math.max(last[1], last[2])) / rng;
        loWick = (Math.min(last[1], last[2]) - last[4]) / rng;
      } else { bodyRatio = 0; upWick = 0; loWick = 0; }
      bodySigned = last[1] > 0 ? (last[2] - last[1]) / last[1] : NaN;
    }
    // Volume features: only if candles carry volume at index 5 (the app
    // drops it, so live these are NaN -> featureStats median in predict).
    var volTrend = NaN, volRatioLast = NaN, logVol60 = NaN;
    var vols = closed.slice(-60).map(function (c) { return fin(c[5]); });
    if (vols.length >= 5 && vols.every(function (v) { return isFinite(v); })) {
      var mean60 = vols.reduce(function (a, b) { return a + b; }, 0) / vols.length;
      var last5 = vols.slice(-5);
      var mean5 = last5.reduce(function (a, b) { return a + b; }, 0) / last5.length;
      volTrend = mean60 > 0 ? mean5 / mean60 : 1;
      volRatioLast = mean60 > 0 ? vols[vols.length - 1] / mean60 : 0;
      logVol60 = Math.log1p(mean60);
    }
    // In-window path stats from completed window candles.
    var win = closed.filter(function (c) {
      return isFinite(open) && c[0] >= open && c[0] < close; });
    var traveled = 0, excUp = 0, excDn = 0, timeAbove = 0.5, crossings = 0;
    if (win.length && strike > 0) {
      var prevPx = strike, prevSign = 0, above = 0;
      win.forEach(function (c) {
        if (prevPx > 0 && c[2] > 0) traveled += Math.abs(Math.log(c[2] / prevPx));
        prevPx = c[2];
        if (c[2] > strike) above++;
        var s = c[2] > strike ? 1 : (c[2] < strike ? -1 : 0);
        if (s && prevSign && s !== prevSign) crossings++;
        if (s) prevSign = s;
      });
      excUp = Math.max.apply(null, win.map(function (c) { return c[3]; })
        .concat([strike])) / strike - 1;
      excDn = Math.min.apply(null, win.map(function (c) { return c[4]; })
        .concat([strike])) / strike - 1;
      timeAbove = above / win.length;
    }
    var d = new Date((isFinite(now) ? now : 0) * 1000);
    var minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes() +
      d.getUTCSeconds() / 60;
    var dow = (d.getUTCDay() + 6) % 7; // Monday=0, UTC

    return {
      dist_usd: isFinite(price) && isFinite(strike) ? price - strike : NaN,
      dist_pct: distPct,
      dist_volnorm: isFinite(distPct)
        ? (sigmaRem > 0 ? distPct / sigmaRem : 0) : NaN,
      minutes_left: minsLeft,
      minutes_elapsed: minsElapsed,
      ret_1m: ret(1), ret_3m: ret(3), ret_5m: ret(5),
      ret_15m: ret(15), ret_60m: ret(60),
      vol_15m: vol15, vol_60m: vol60,
      vol_ratio: isFinite(vol15) && isFinite(vol60)
        ? (vol60 === 0 ? 1 : vol15 / vol60) : NaN,
      range_pos_15m: r15.pos, range_pos_60m: r60.pos,
      range_width_60m_pct: isFinite(r60.hi) && price > 0
        ? (r60.hi - r60.lo) / price : NaN,
      body_ratio: bodyRatio, upper_wick_ratio: upWick,
      lower_wick_ratio: loWick, body_signed_pct: bodySigned,
      vol_trend_5_60: volTrend, vol_ratio_last: volRatioLast,
      log_vol_60m: logVol60,
      tod_sin: Math.sin(2 * Math.PI * minuteOfDay / 1440),
      tod_cos: Math.cos(2 * Math.PI * minuteOfDay / 1440),
      dow_sin: Math.sin(2 * Math.PI * dow / 7),
      dow_cos: Math.cos(2 * Math.PI * dow / 7),
      dist_traveled_pct: traveled,
      max_excursion_up_pct: excUp,
      max_excursion_down_pct: excDn,
      time_above_frac: timeAbove,
      strike_crossings: crossings,
      sigma_remaining_pct: sigmaRem,
      _nCandles: closed.length
    };
  }

  // ---- tree evaluator (contract node format, exact) --------------------
  function evalTree(tree, vec) {
    var nodes = (tree && tree.nodes) || [];
    var i = 0, guard = 0;
    while (i >= 0 && i < nodes.length && guard++ < 4096) {
      var n = nodes[i];
      if (!Array.isArray(n) || n[0] === -1 || n[0] == null) return fin(n && n[4], 0);
      var x = vec[n[0]];
      if (x == null || !isFinite(x)) i = n[5] === 1 ? n[2] : n[3];
      else i = x <= n[1] ? n[2] : n[3];
    }
    return 0;
  }
  // Raw = init + sum of leaf values. Leaf values already include the
  // learning-rate shrinkage; learningRate is informational only.
  function evalEnsemble(ens, vec) {
    if (!ens || !Array.isArray(ens.trees)) return null;
    var raw = fin(ens.init, 0);
    for (var i = 0; i < ens.trees.length; i++) raw += evalTree(ens.trees[i], vec);
    return raw;
  }
  function calibrate(cal, raw) {
    if (cal && cal.type === "platt" && cal.params)
      return sigmoid(fin(cal.params.a, 1) * raw + fin(cal.params.b, 0));
    if (cal && cal.type === "isotonic" && cal.params &&
        Array.isArray(cal.params.x) && Array.isArray(cal.params.y) &&
        cal.params.x.length && cal.params.x.length === cal.params.y.length) {
      var p = sigmoid(raw), xs = cal.params.x, ys = cal.params.y;
      if (p <= xs[0]) return ys[0];
      for (var i = 1; i < xs.length; i++) if (p <= xs[i]) {
        var x0 = xs[i - 1], x1 = xs[i];
        return x1 > x0 ? ys[i - 1] + (ys[i] - ys[i - 1]) * (p - x0) / (x1 - x0)
                       : ys[i];
      }
      return ys[ys.length - 1];
    }
    return sigmoid(raw);
  }

  function modelData() {
    return (typeof window !== "undefined" && window.LP_LOCAL_MODEL) || null;
  }
  function modelReady(m) {
    return !!(m && m.version && m.version !== 0 && m.direction &&
      Array.isArray(m.direction.trees) && m.direction.trees.length &&
      Array.isArray(m.features) && m.features.length);
  }
  // Feature vector in the model's feature order; unavailable features
  // substitute featureStats[name].median, else NaN (missingGoLeft).
  function featureVector(feats, m) {
    var stats = m.featureStats || {};
    return m.features.map(function (name) {
      var v = feats[name];
      if (v != null && isFinite(v)) return v;
      var med = stats[name] && stats[name].median;
      return med != null && isFinite(med) ? +med : NaN;
    });
  }

  // predict(state, model?) -> {status, pUp, end, q10, q50, q90 (prices),
  // qFrac:{q10,q50,q90} end-move fractions, features, vec}
  function predict(st, m) {
    m = m || modelData();
    if (!modelReady(m)) return {status: "missing"};
    if (!st || !(st.price > 0) || !(st.strike > 0) ||
        !(st.close > st.open)) return {status: "waiting"};
    var feats = buildFeatures(st);
    // v1.9: predict as soon as price+strike are known; missing candle
    // features substitute medians. Warming predictions display but are
    // not recorded for grading until 15 candles back them.
    var warming = feats._nCandles < 15;
    var vec = featureVector(feats, m);
    var raw = evalEnsemble(m.direction, vec);
    if (raw == null || !isFinite(raw)) return {status: "error"};
    var pUp = calibrate(m.calibration, raw);
    var price = +st.price, qf = {};
    ["q10", "q50", "q90"].forEach(function (k) {
      var ens = m.quantiles && m.quantiles[k];
      var r = ens ? evalEnsemble(ens, vec) : null;
      qf[k] = r != null && isFinite(r) ? r : null;
    });
    if (qf.q10 != null && qf.q50 != null && qf.q90 != null) {
      var sorted = [qf.q10, qf.q50, qf.q90].sort(function (a, b) { return a - b; });
      qf.q10 = sorted[0]; qf.q50 = sorted[1]; qf.q90 = sorted[2];
    }
    function qPrice(k) { return qf[k] == null ? null : price * (1 + qf[k]); }
    var sens = clampSens(st.sensitivity == null ? 1 : st.sensitivity);
    return {status: "ok", warming: warming, nCandles: feats._nCandles,
      pUp: pUp, pUpAdj: adjustP(pUp, sens),
      sensitivity: sens, end: qPrice("q50"),
      q10: qPrice("q10"), q50: qPrice("q50"), q90: qPrice("q90"),
      qFrac: qf, features: feats, vec: vec, version: m.version};
  }

  // ---- grading store ---------------------------------------------------
  function loadStore() {
    try {
      var s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && typeof s === "object")
        return {pending: s.pending || {}, graded: s.graded || []};
    } catch (e) {}
    return {pending: {}, graded: []};
  }
  var store = (typeof localStorage !== "undefined")
    ? loadStore() : {pending: {}, graded: []};
  function saveStore() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) {}
  }

  // Record a snapshot for the current window (window open + per-minute,
  // bounded to one per minute-left bucket, max 16).
  function recordSnapshot(st, pred) {
    if (!st || !(st.close > 0) || !pred || pred.status !== "ok" || pred.warming) return false;
    var key = String(Math.round(st.close));
    var rec = store.pending[key] || (store.pending[key] = {
      close: Math.round(st.close), open: Math.round(st.open || st.close - 900),
      strike: fin(st.strike, 0), snaps: []});
    if (fin(st.strike, 0) > 0) rec.strike = fin(st.strike, 0);
    var minsLeft = Math.round((st.close - st.now) / 60);
    if (rec.snaps.some(function (s) { return s.minsLeft === minsLeft; }))
      return false;
    rec.snaps.push({t: Math.round(st.now), minsLeft: minsLeft,
      pUp: +pred.pUp.toFixed(4),
      pUpAdj: pred.pUpAdj != null ? +pred.pUpAdj.toFixed(4) : null,
      end: pred.end != null ? +pred.end.toFixed(2) : null,
      q10: pred.q10 != null ? +pred.q10.toFixed(2) : null,
      q90: pred.q90 != null ? +pred.q90.toFixed(2) : null,
      quoteUp: st.quoteUp != null && isFinite(st.quoteUp)
        ? +((+st.quoteUp <= 1 ? +st.quoteUp : +st.quoteUp / 100)).toFixed(4) : null,
      modelP: st.modelP != null && isFinite(st.modelP)
        ? +(+st.modelP).toFixed(4) : null,
      price: +fin(st.price, 0).toFixed(2)});
    rec.snaps.sort(function (a, b) { return b.minsLeft - a.minsLeft; });
    rec.snaps = rec.snaps.slice(0, MAX_SNAPS);
    Object.keys(store.pending).forEach(function (k) {
      if (+k < st.now - 7200) delete store.pending[k];
    });
    saveStore();
    return true;
  }

  function dirHit(p, up) {
    return p == null ? null : ((p >= 0.5) === !!up ? 1 : 0);
  }
  // Grade vs strike: up = end (settlement average when the saved row has
  // one, else recorded end) at/above strike. Head = earliest snapshot
  // (window-open prediction; same snapshot for model/quote comparison).
  function gradeWindow(close, end, strike) {
    var key = String(Math.round(close)), rec = store.pending[key];
    if (!rec || !(end > 0) || !(strike > 0) || !rec.snaps.length) return false;
    var up = end >= strike ? 1 : 0;
    var head = rec.snaps[0];
    var graded = {
      close: rec.close, strike: +strike.toFixed(2), end: +end.toFixed(2),
      up: up, openPred: head, snaps: rec.snaps,
      dirHit: dirHit(head.pUp, up),
      modelHit: dirHit(head.modelP, up),
      quoteHit: dirHit(head.quoteUp, up),
      endErr: head.end != null ? +(head.end - end).toFixed(2) : null,
      bandHit: head.q10 != null && head.q90 != null
        ? (end >= head.q10 && end <= head.q90 ? 1 : 0) : null,
      brier: +(Math.pow(head.pUp - up, 2)).toFixed(4),
      modelBrier: head.modelP != null
        ? +(Math.pow(head.modelP - up, 2)).toFixed(4) : null,
      quoteBrier: head.quoteUp != null
        ? +(Math.pow(head.quoteUp - up, 2)).toFixed(4) : null,
      gradedAt: Math.round(Date.now() / 1000)
    };
    delete store.pending[key];
    store.graded = store.graded.filter(function (g) {
      return g.close !== graded.close; });
    store.graded.push(graded);
    store.graded.sort(function (a, b) { return a.close - b.close; });
    store.graded = store.graded.slice(-MAX_GRADED);
    saveStore();
    return true;
  }

  function liveRows(rows) {
    // v73 defense-in-depth: history/sandbox grades never count toward
    // the local-model live gate, even if fed in directly.
    return (rows || []).filter(function (g) { return g &&
      g._src !== "kalshi-history" && g.source !== "kalshi-history" &&
      g._src !== "manual-sandbox" && g.source !== "manual-sandbox"; });
  }
  function stats(rows) {
    rows = liveRows(rows);
    function acc(key) {
      var v = rows.map(function (g) { return g[key]; })
        .filter(function (x) { return x != null; });
      return v.length
        ? {n: v.length,
           acc: v.reduce(function (a, b) { return a + b; }, 0) / v.length}
        : {n: 0, acc: null};
    }
    var errs = rows.map(function (g) { return g.endErr; })
      .filter(function (x) { return x != null; });
    return {n: rows.length, dir: acc("dirHit"), model: acc("modelHit"),
      quote: acc("quoteHit"), band: acc("bandHit"),
      maeEnd: errs.length
        ? errs.reduce(function (a, b) { return a + Math.abs(b); }, 0) / errs.length
        : null};
  }
  // Gate: blend weight locked at 0. Unlocks (capped at BLEND_CAP) only
  // with 100 graded windows where local direction accuracy strictly beats
  // BOTH the current model and the Kalshi quote over the latest 100
  // (all 100 must have model + quote recorded). Passing does not wire
  // any influence in this build — shadow only.
  function gate(rows, capPct) {
    if (capPct == null) {
      var lst = liveState();
      capPct = lst && lst.blendCapPct != null ? lst.blendCapPct : 25;
    }
    var cap = clampCapPct(capPct) / 100;
    rows = liveRows(rows || store.graded).slice(-100);
    var s = stats(rows);
    var passed = rows.length >= 100 && s.dir.acc != null &&
      s.model.n >= 100 && s.dir.acc > s.model.acc &&
      s.quote.n >= 100 && s.dir.acc > s.quote.acc;
    return {passed: !!passed, locked: !passed, shadow: true,
      blendWeight: passed ? cap : 0, blendCap: cap,
      n: rows.length, dir: s.dir, model: s.model, quote: s.quote,
      band: s.band, maeEnd: s.maeEnd};
  }

  // ---- live wiring (browser only; read-only w.r.t. app state) ----------
  var cached = null, cachedAt = 0;
  function liveState() {
    try {
      return (typeof window !== "undefined" && window.__lpState)
        ? window.__lpState() : null;
    } catch (e) { return null; }
  }
  function current() {
    var nowMs = Date.now();
    if (cached && nowMs - cachedAt < 5000 &&
        !(cached.status === "missing" && modelReady(modelData())))
      return cached;
    var st = liveState();
    if (!st) return null;
    if (st.enabled === false) {
      cached = {status: "disabled"}; cachedAt = nowMs; return cached;
    }
    var pred = predict(st);
    // Learning-loop calibration (v62): display only. recordSnapshot,
    // grading and the shadow gate always use raw pred.pUp.
    try {
      var cal = (typeof window !== "undefined" &&
        window.__lpLearningCalibration)
        ? window.__lpLearningCalibration() : null;
      if (cal && pred.status === "ok" && pred.pUp != null) {
        var z = Math.log(Math.max(1e-4, Math.min(1 - 1e-4, pred.pUp)) /
          (1 - Math.max(1e-4, Math.min(1 - 1e-4, pred.pUp))));
        pred.pUpCal = 1 / (1 + Math.exp(-(cal.a * z + cal.b)));
        pred.calVersion = cal.version || null;
      }
    } catch (e) {}
    pred.close = st.close; pred.strike = st.strike;
    pred.price = st.price; pred.modelP = st.modelP;
    pred.quoteUp = st.quoteUp != null && isFinite(st.quoteUp) ? (+st.quoteUp <= 1 ? +st.quoteUp : +st.quoteUp / 100) : null; pred.overlay = st.overlay !== false;
    cached = pred; cachedAt = nowMs;
    return pred;
  }
  function fmt$(x) {
    return x == null || !isFinite(x) ? "—"
      : "$" + Math.round(x).toLocaleString("en-US");
  }
  function tileText() {
    var st = liveState();
    if (st && st.enabled === false) return "Local model: off (Settings) · shadow";
    var pred = current(), g = gate();
    var last = g.n
      ? " · last " + g.n + " dir " + Math.round(g.dir.acc * 100) + "%" +
        (g.model.acc != null
          ? " vs model " + Math.round(g.model.acc * 100) + "%" : "") +
        (g.quote.acc != null
          ? " · vs quote " + Math.round(g.quote.acc * 100) + "%" : "")
      : " · no graded windows yet";
    var gateTxt = g.passed
      ? " · gate passed (still shadow, not wired to trades)"
      : " · gate " + Math.min(g.n, 100) +
        "/100 (blend locked at 0 until it beats model + quote)";
    if (!pred)
      return "Local model: waiting for live price/strike · shadow" +
        last + gateTxt;
    if (pred.status === "missing")
      return "Local model data missing — model file did not load · shadow" +
        last + gateTxt;
    if (pred.status === "error")
      return "Local model error — prediction failed, see Watchdog · shadow" +
        last + gateTxt;
    if (pred.status === "disabled")
      return "Local model: off (Settings) · shadow";
    if (pred.status === "candles")
      return "Local model: waiting for candles (" + pred.nCandles +
        "/15) · shadow" + last + gateTxt;
    if (pred.status !== "ok")
      return "Local model: waiting for live price/strike · shadow" +
        last + gateTxt;
    var pf = prefs(st), pDisp = pred.pUpAdj != null ? pred.pUpAdj : pred.pUp;
    var side = pDisp >= 0.5 ? "UP" : "DOWN";
    var pct = Math.min(99, Math.round(Math.max(pDisp, 1 - pDisp) * 100)); // display cap; raw grading unchanged
    var adjTxt = pf.sensitivity !== 1
      ? " (adj ×" + pf.sensitivity.toFixed(2) + ", raw " +
        Math.min(99, Math.max(1, Math.round(pred.pUp * 100))) + "% UP)" : "";
    var band = pred.q10 != null && pred.q90 != null
      ? " (band " + fmt$(pred.q10) + "–" + fmt$(pred.q90) + ")" : "";
    var vsQuote = "";
    if (pred.quoteUp != null && isFinite(pred.quoteUp)) {
      vsQuote = " · vs quote " + Math.min(99, Math.max(1, Math.round(pred.quoteUp * 100))) + "% UP";
      if (pct >= pf.minConf)
        vsQuote += " · " + edgeLabel(pDisp, pred.quoteUp);
    }
    return "Local model: " + side + " " + pct + "%" + adjTxt +
      " · end " + fmt$(pred.end) +
      band + " · shadow" + vsQuote + last + gateTxt;
  }


  // ---- GUI module (v60): pure render helpers, tested in node ----------
  function pctDisp(p) { // display cap 1..99; grading uses raw
    return p == null || !isFinite(p) ? null
      : Math.min(99, Math.max(1, Math.round(p * 100)));
  }
  // Plain signed edge vs quote: local more bearish than quote reads
  // "+10¢ DOWN vs quote" (never the old confusing "-10¢ DOWN").
  function edgeLabel(pDisp, quoteUp) {
    if (pDisp == null || quoteUp == null ||
        !isFinite(pDisp) || !isFinite(quoteUp)) return "edge vs quote —";
    var e = Math.round((pDisp - quoteUp) * 100);
    if (!e) return "in line with quote (0¢)";
    return "local sees +" + Math.abs(e) + "¢ " + (e > 0 ? "UP" : "DOWN") +
      " vs quote";
  }
  function bandScale(q10, q90, strike, price, end) {
    var vals = [q10, q90, strike, price, end].filter(function (v) {
      return v != null && isFinite(v) && v > 0; });
    if (!vals.length) return null;
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var pad = Math.max((hi - lo) * 0.12, hi * 0.0004, 1);
    lo -= pad; hi += pad;
    function pos(v) {
      return v == null || !isFinite(v) ? null
        : clamp((v - lo) / (hi - lo) * 100, 0, 100);
    }
    return {lo: lo, hi: hi, pos: pos};
  }
  function escHtml(x) {
    return String(x == null ? "" : x).replace(/[&<>"]/g, function (c) {
      return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]; });
  }
  function barRow(label, p, cls, note) {
    var pct = pctDisp(p);
    return '<div class="lm-row"><span class="lm-lab">' + escHtml(label) +
      '</span><span class="lm-track"><span class="lm-fill ' + cls +
      '" style="width:' + (pct == null ? 0 : pct) + '%"></span></span>' +
      '<span class="lm-val">' + (pct == null ? "—" : pct + "%") +
      (note ? ' <span class="lm-note">' + escHtml(note) + "</span>" : "") +
      "</span></div>";
  }
  // guiHtml(pred, st, g, pf) -> module body HTML. Pure: no DOM access.
  function guiHtml(pred, st, g, pf) {
    st = st || {}; pf = pf || prefs(st); g = g || gate();
    var h = "";
    var gateN = Math.min(g.n, 100);
    var accHtml = "";
    if (g.n) {
      var small = g.n < 20 ? " · small sample" : "";
      accHtml = '<div class="lm-sec">Last ' + g.n + ' graded · direction' +
        small + "</div>" +
        barRow("Local", g.dir.acc, "lm-local", g.dir.n + " graded") +
        barRow("Main model", g.model.acc, "lm-model",
          g.model.n ? g.model.n + " graded" : "no data") +
        barRow("Kalshi quote", g.quote.acc, "lm-quote",
          g.quote.n ? g.quote.n + " graded" : "no data");
    } else {
      accHtml = '<div class="lm-sec">Graded accuracy</div>' +
        '<div class="tiny">No graded windows yet — predictions grade ' +
        "when each window closes.</div>";
    }
    var gateHtml = '<div class="lm-sec">Shadow gate</div>' +
      '<div class="lm-track lm-gate"><span class="lm-fill lm-gatefill" ' +
      'style="width:' + gateN + '%"></span></div>' +
      '<div class="tiny">' + (g.passed
        ? "Gate passed — blend cap " + pf.blendCapPct +
          "% (still shadow, not wired to trades)"
        : "Gate " + gateN + "/100 · blend locked at 0 · unlocks at 100 " +
          "graded windows only if local beats main model + Kalshi quote; " +
          "then blend cap " + pf.blendCapPct + "% applies") + "</div>";
    if (pf.enabled === false)
      return '<div class="empty">Local model is off — flip the switch ' +
        "above to turn it on. Shadow only: never affects trades.</div>" +
        accHtml + gateHtml;
    if (!pred)
      return '<div class="empty">Waiting for live price/strike…</div>' +
        accHtml + gateHtml;
    if (pred.status === "missing")
      return '<div class="empty">Local model data missing — model file ' +
        "did not load. Reinstall/update the app; shadow only.</div>" +
        accHtml + gateHtml;
    if (pred.status === "error")
      return '<div class="empty">Local model error — prediction failed. ' +
        "Check Watchdog; shadow only.</div>" + accHtml + gateHtml;
    if (pred.status !== "ok")
      return '<div class="empty">Waiting for live price/strike…</div>' +
        accHtml + gateHtml;
    var pDisp = pred.pUpAdj != null ? pred.pUpAdj : pred.pUp;
    var upPct = pctDisp(pDisp), dnPct = 100 - upPct;
    var side = pDisp >= 0.5 ? "UP" : "DOWN";
    var conf = Math.max(upPct, dnPct);
    h += '<div class="lm-head"><span class="lm-side ' +
      (side === "UP" ? "lm-up-t" : "lm-dn-t") + '">' + side + " " + conf +
      '%</span><span class="tiny">end ' + fmt$(pred.end) +
      (pred.warming ? " · warming up (few candles, not graded)" : "") +
      (pf.sensitivity !== 1
        ? " · adj ×" + pf.sensitivity.toFixed(2) + ", raw " +
          pctDisp(pred.pUp) + "% UP" : "") +
      (pred.pUpCal != null
        ? " · calibrated " + pctDisp(pred.pUpCal) + "% UP (raw " +
          pctDisp(pred.pUp) + "%, grading/gate raw)" : "") +
      "</span></div>";
    h += '<div class="lm-gauge" role="img" aria-label="Local model ' +
      upPct + '% up, ' + dnPct + '% down">' +
      '<span class="lm-g-up" style="width:' + upPct + '%"></span>' +
      '<span class="lm-g-dn" style="width:' + dnPct + '%"></span></div>' +
      '<div class="lm-gauge-lab"><span>UP ' + upPct + '%</span>' +
      "<span>DOWN " + dnPct + "%</span></div>";
    // Band bar with strike + live markers
    var bs = bandScale(pred.q10, pred.q90, st.strike, st.price, pred.end);
    if (bs && pred.q10 != null && pred.q90 != null) {
      var bL = bs.pos(pred.q10), bW = Math.max(1, bs.pos(pred.q90) - bL);
      h += '<div class="lm-sec">End band (80% range) ' + fmt$(pred.q10) +
        "–" + fmt$(pred.q90) + "</div>" +
        '<div class="lm-band">' +
        '<span class="lm-bandseg" style="left:' + bL + "%;width:" + bW +
        '%"></span>' +
        (bs.pos(pred.end) != null
          ? '<span class="lm-mark lm-mark-end" style="left:' +
            bs.pos(pred.end) + '%" title="Predicted end"></span>' : "") +
        (bs.pos(st.strike) != null
          ? '<span class="lm-mark lm-mark-strike" style="left:' +
            bs.pos(st.strike) + '%" title="Strike"></span>' : "") +
        (bs.pos(st.price) != null
          ? '<span class="lm-mark lm-mark-live" style="left:' +
            bs.pos(st.price) + '%" title="Live price"></span>' : "") +
        "</div>" +
        '<div class="lm-band-lab"><span>' + fmt$(bs.lo) + "</span>" +
        "<span>◆ end · | strike · ● live</span><span>" + fmt$(bs.hi) +
        "</span></div>";
    }
    h += '<div class="lm-sec">UP chance vs</div>' +
      barRow("Local", pDisp, "lm-local", "") +
      barRow("Kalshi quote", pred.quoteUp, "lm-quote",
        pred.quoteUp == null ? "no fresh quote" : "") +
      barRow("Main model", st.modelP, "lm-model", "");
    var edgeCls = conf >= pf.minConf ? "lm-edge-hot" : "tiny";
    h += '<div class="' + edgeCls + '">' +
      escHtml(edgeLabel(pDisp, pred.quoteUp)) +
      (conf >= pf.minConf ? " · above your " + pf.minConf +
        "% highlight threshold" : " · below " + pf.minConf +
        "% highlight threshold") + "</div>";
    return h + accHtml + gateHtml;
  }
  function badgeText(st, g) {
    if (st && st.enabled === false) return "off · shadow";
    g = g || gate();
    return g.passed ? "shadow · gate passed"
      : "shadow · gate " + Math.min(g.n, 100) + "/100";
  }
  function compactText() {
    var st = liveState(), pred = current(), g = gate();
    if (st && st.enabled === false)
      return "Local model off — open Local Model module to turn on";
    if (!pred || pred.status !== "ok")
      return "Local model: waiting · shadow · gate " +
        Math.min(g.n, 100) + "/100 — tap for module";
    var pf = prefs(st), pDisp = pred.pUpAdj != null ? pred.pUpAdj : pred.pUp;
    var side = pDisp >= 0.5 ? "UP" : "DOWN";
    var conf = Math.min(99, Math.round(Math.max(pDisp, 1 - pDisp) * 100));
    return "Local model: " + side + " " + conf + "% · end " +
      fmt$(pred.end) + " · shadow · gate " + Math.min(g.n, 100) +
      "/100 — tap for module";
  }

  // ---- customization controls (module + Settings, synced via ST) -------
  function modelInfo() {
    var m = modelData();
    if (!modelReady(m)) return "Model data missing";
    var d = m.trainedAt ? String(m.trainedAt).slice(0, 10) : "?";
    var w = m.trainingWindows
      ? " · " + (+m.trainingWindows).toLocaleString("en-US") + " windows" : "";
    return "Model " + (m.version || "?") + " · trained " + d + w +
      (m.trainingData ? " · " + m.trainingData : "");
  }
  function resetHistory() {
    store = {pending: {}, graded: []}; saveStore(); cached = null;
  }
  function setPref(key, val) {
    try {
      if (typeof window !== "undefined" && window.__lpSetLocalModelPref)
        window.__lpSetLocalModelPref(key, val);
    } catch (e) {}
    cached = null; syncControls(); tick();
  }
  var ctrlEls = null;
  function buildControls() {
    if (typeof document === "undefined" || ctrlEls) return;
    var on = document.getElementById("lm_on");
    if (!on) return; // module markup missing; retry next tick
    ctrlEls = {on: on, band: document.getElementById("lm_band"),
      sens: document.getElementById("lm_sens"), cap: document.getElementById("lm_cap"),
      conf: document.getElementById("lm_conf"), sensVal: document.getElementById("lm_sensVal"),
      capVal: document.getElementById("lm_capVal"), confVal: document.getElementById("lm_confVal"),
      info: document.getElementById("lm_info")};
    ctrlEls.on.onchange = function () { setPref("localModel", ctrlEls.on.checked); };
    ctrlEls.band.onchange = function () { setPref("localModelOverlay", ctrlEls.band.checked); };
    ctrlEls.sens.oninput = function () { setPref("localModelSensitivity", +ctrlEls.sens.value); };
    ctrlEls.cap.oninput = function () { setPref("localModelBlendCap", +ctrlEls.cap.value); };
    ctrlEls.conf.oninput = function () { setPref("localModelMinConf", +ctrlEls.conf.value); };
    var reset = document.getElementById("lm_reset");
    if (reset) reset.onclick = function () {
      if (typeof confirm === "undefined" ||
          confirm("Reset local model grading history? Gate progress (n/100) restarts.")) {
        resetHistory(); tick();
      }
    };
    syncControls();
  }
  function syncControls() {
    if (!ctrlEls) return;
    var pf = prefs(liveState());
    var ae = typeof document !== "undefined" ? document.activeElement : null;
    if (ae !== ctrlEls.on) ctrlEls.on.checked = pf.enabled;
    if (ae !== ctrlEls.band) ctrlEls.band.checked = pf.overlay;
    if (ae !== ctrlEls.sens) ctrlEls.sens.value = pf.sensitivity;
    if (ae !== ctrlEls.cap) ctrlEls.cap.value = pf.blendCapPct;
    if (ae !== ctrlEls.conf) ctrlEls.conf.value = pf.minConf;
    ctrlEls.sensVal.textContent = "×" + pf.sensitivity.toFixed(2);
    ctrlEls.capVal.textContent = pf.blendCapPct + "%";
    ctrlEls.confVal.textContent = pf.minConf + "%";
    ctrlEls.info.textContent = modelInfo();
    [ctrlEls.band, ctrlEls.sens, ctrlEls.cap, ctrlEls.conf].forEach(function (el) {
      if (!el) return;
      el.disabled = !pf.enabled;
      if (el.parentNode && el.parentNode.style) el.parentNode.style.opacity = pf.enabled ? "" : "0.45";
    });
    // Settings mirrors (same ST keys)
    [["s_localModelSens", pf.sensitivity, "s_localModelSensVal", "×" + pf.sensitivity.toFixed(2)],
     ["s_localModelCap", pf.blendCapPct, "s_localModelCapVal", pf.blendCapPct + "%"],
     ["s_localModelConf", pf.minConf, "s_localModelConfVal", pf.minConf + "%"]
    ].forEach(function (r) {
      var el = document.getElementById(r[0]), lab = document.getElementById(r[2]);
      if (el && ae !== el) el.value = r[1];
      if (lab) lab.textContent = r[3];
    });
    [["s_localModel", pf.enabled], ["s_localModelOverlay", pf.overlay]].forEach(function (r) {
      var el = document.getElementById(r[0]);
      if (el && ae !== el) el.checked = r[1];
    });
    var si = document.getElementById("s_localModelInfo");
    if (si) si.textContent = modelInfo();
  }
  function tick() {
    var st = liveState(); if (!st) return;
    try {
      if (Array.isArray(st.saved)) for (var i = 0; i < st.saved.length; i++) {
        var w = st.saved[i];
        if (!w || !store.pending[String(Math.round(w.close))]) continue;
        var end = w.settle_avg > 0 ? w.settle_avg : w.end;
        if (end > 0 && w.strike > 0 && w.close <= st.now)
          gradeWindow(w.close, end, w.strike);
      }
      if (st.enabled !== false && st.close > st.now) {
        var pred = predict(st);
        if (pred.status === "ok") recordSnapshot(st, pred);
      }
      buildControls(); syncControls();
      var pf = prefs(st), g = gate(), pred2 = current();
      var gui = document.getElementById("lmGui");
      if (gui) {
        var html = guiHtml(pred2, st, g, pf);
        if (gui._lmHtml !== html) { gui.innerHTML = html; gui._lmHtml = html; }
      }
      var badge = document.getElementById("lmBadge");
      if (badge) {
        var bt = badgeText(st, g);
        if (badge.textContent !== bt) badge.textContent = bt;
        badge.className = "chip " + (pf.enabled === false ? "r"
          : g.passed ? "g" : "a");
      }
      var sub = document.getElementById("lmSub");
      if (sub) {
        var stxt = pf.enabled === false ? "Off · shadow only"
          : pred2 && pred2.status === "ok"
            ? (pred2.pUpAdj >= 0.5 ? "UP " : "DOWN ") +
              Math.min(99, Math.round(Math.max(pred2.pUpAdj, 1 - pred2.pUpAdj) * 100)) +
              "% · end " + fmt$(pred2.end) + " · shadow"
            : "On-device trained model · shadow";
        if (sub.textContent !== stxt) sub.textContent = stxt;
      }
      // Forecaster card: compact one-line summary, tap scrolls to module
      // and expands it (no duplicate controls there).
      var el = document.getElementById("localModelTile");
      if (el) {
        el.hidden = false;
        var txt = compactText();
        if (el.textContent !== txt) el.textContent = txt;
        el.style.cursor = "pointer";
        el.onclick = function () {
          var card = document.getElementById("localCard");
          if (!card) return;
          card.classList.remove("collapsed", "qol-collapsed");
          try {
            window.dispatchEvent(new CustomEvent("lp-module-collapsed",
              {detail: {id: "localCard", collapsed: false}}));
          } catch (e) {}
          if (card.scrollIntoView)
            card.scrollIntoView({behavior: "smooth", block: "start"});
        };
      }
    } catch (e) { /* shadow module must never break the app */ }
  }
  if (typeof document !== "undefined") {
    if (window.LP_CORE) window.LP_CORE.scheduler.register("local-model",5000,tick,{heavy:true,priority:4});
    else if (typeof setInterval !== "undefined") setInterval(tick, 5000);
    setTimeout(tick, 1500);
  }

  var api = {
    FEATURES: FEATURES,
    features: buildFeatures,
    featureVector: featureVector,
    predict: predict,
    evalTree: evalTree,
    evalEnsemble: evalEnsemble,
    calibrate: calibrate,
    recordSnapshot: recordSnapshot,
    gradeWindow: gradeWindow,
    grade: gradeWindow,
    gate: gate,
    stats: function () { return stats(store.graded.slice(-100)); },
    current: current,
    tileText: tileText, guiHtml: guiHtml, edgeLabel: edgeLabel,
    bandScale: bandScale, badgeText: badgeText, compactText: compactText,
    modelReady: function () { return modelReady(modelData()); },
    adjustP: adjustP, prefs: prefs, modelInfo: modelInfo,
    resetHistory: resetHistory, syncControls: syncControls,
    exportData: function () { return JSON.parse(JSON.stringify(store.graded)); },
    importData: function (rows) {
      if (!Array.isArray(rows)) return 0;
      var by = {};
      store.graded.forEach(function (g) { by[g.close] = g; });
      var added = 0;
      rows.slice(-MAX_GRADED).forEach(function (g) {
        if (g && isFinite(g.close) && g.openPred && !by[g.close]) {
          by[g.close] = g; added++;
        }
      });
      store.graded = Object.keys(by).map(function (k) { return by[k]; })
        .sort(function (a, b) { return a.close - b.close; })
        .slice(-MAX_GRADED);
      saveStore();
      return added;
    },
    _store: function () { return store; },
    _reset: function () {
      store = {pending: {}, graded: []}; saveStore(); cached = null;
    }
  };
  if (typeof window !== "undefined") window.__lpLocalModel = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
