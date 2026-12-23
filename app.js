(() => {
"use strict";
// Back off when an API answers 429 (rate limited) instead of hammering it
(function () {
  const real = window.fetch.bind(window), hold = {};
  let sent = [], reqSession = 0; const reqStart = Date.now(), reqTimes = [];
  // Count only requests actually sent to the Worker (not locally-blocked synthetic
  // 429s), so the budget tile shows real quota use. Day key is local date.
  const reqDayKey = () => { const d = new Date(); return "lp_req_" + d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); };
  const countReq = () => { reqSession++; reqTimes.push(Date.now()); try { const k = reqDayKey(); localStorage.setItem(k, String((+localStorage.getItem(k) || 0) + 1)); } catch(e) {} };
  window.__lpReqToday = () => { try { return +localStorage.getItem(reqDayKey()) || 0; } catch(e) { return reqSession; } };
  window.__lpReqSession = () => reqSession;
  // Projected requests/day at the recent (last-hour) rate; needs 10+ min of session.
  window.__lpReqPerDayEst = () => reqEstimate(reqTimes, Date.now(), reqStart);
  // Optional split quote proxy (v46): public Kalshi quote GETs (/api/kalshi/*)
  // can go to a user-run proxy (e.g. Supabase Edge Function) instead of the
  // Cloudflare Worker, saving ~5.7k Worker invocations/day. Contract:
  // GET <proxyUrl>?path=<url-encoded "/markets?..." or "/markets/<ticker>">.
  // Signed/live Kalshi routes (/api/klive/*, /api/kdemo/*) NEVER use it.
  // On proxy network/404/429/5xx failure we fall back to the Worker for that
  // request and hold the proxy off with backoff (2m doubling, cap 15m).
  const QUOTE_PER_DAY = 5664; // measured public-quote polling, one device, 24h
  const qpPrivate = (h) => { h = String(h || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "0.0.0.0") return true;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) { const p = h.split(".").map(Number);
      return p[0] === 10 || p[0] === 127 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 0; }
    if (h.includes(":")) return h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
    return false; };
  // Returns "" for empty (proxy off), normalized URL string, or null if invalid.
  const qpValid = (raw) => { const s = String(raw == null ? "" : raw).trim(); if (!s) return "";
    try { const u = new URL(s);
      if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || qpPrivate(u.hostname)) return null;
      return u.toString().replace(/\/$/, ""); } catch (e) { return null; } };
  const qpBuild = (proxy, apiUrl) => proxy + "?path=" + encodeURIComponent(String(apiUrl).slice("/api/kalshi".length));
  const qpBudget = (est, proxyActive) => est == null ? null :
    { cf: est, alt: proxyActive ? est + QUOTE_PER_DAY : Math.max(0, est - QUOTE_PER_DAY), saved: QUOTE_PER_DAY, proxyActive: !!proxyActive };
  let qpHoldUntil = 0, qpFails = 0, qpSession = 0; const qpTimes = [];
  const qpRoute = { mode: "worker", at: 0, err: "" };
  const qpDayKey = () => "lp_proxy_" + reqDayKey().slice(7);
  window.__lpQuoteProxy = { valid: qpValid, build: qpBuild, budget: qpBudget, perDay: QUOTE_PER_DAY,
    route: () => ({ mode: qpRoute.mode, at: qpRoute.at, err: qpRoute.err, holdUntil: qpHoldUntil, fails: qpFails }),
    reset: () => { qpHoldUntil = 0; qpFails = 0; qpRoute.mode = "worker"; qpRoute.err = ""; },
    today: () => { try { return +localStorage.getItem(qpDayKey()) || 0; } catch (e) { return qpSession; } },
    perDayEst: () => reqEstimate(qpTimes, Date.now(), reqStart) };
  window.fetch = async function (input, opts) {
    const url = String((input && input.url) || input);
    const method = ((opts && opts.method) || (input && input.method) || "GET").toUpperCase();
    if (url.startsWith("/api/kalshi/") && method === "GET") {
      try { if (typeof ST !== "undefined" && ST.leaderPoll !== false && window.__lpIsLeader && !window.__lpIsLeader()) return new Response(JSON.stringify({error:"non-leader tab: model quotes"}), {status:429, headers:{"Content-Type":"application/json"}}); } catch(e) {}
      const t = Date.now(); sent = sent.filter((x) => t - x < 60000);
      if (sent.length >= 40) return new Response(JSON.stringify({error:"slowed down"}), {status: 429, headers:{"Content-Type":"application/json"}});
      sent.push(t);
      const proxy = qpValid(typeof ST !== "undefined" && ST.quoteProxyMode !== "off" ? ST.quoteProxyUrl : "");
      if (proxy && Date.now() >= qpHoldUntil) {
        try {
          qpSession++; qpTimes.push(Date.now());
          try { const k = qpDayKey(); localStorage.setItem(k, String((+localStorage.getItem(k) || 0) + 1)); } catch (e) {}
          const pr = await real(qpBuild(proxy, url), {method: "GET", headers: {"Accept": "application/json"}});
          if (pr.status === 404 || pr.status === 429 || pr.status >= 500) throw new Error("proxy HTTP " + pr.status);
          qpFails = 0; qpRoute.mode = "proxy"; qpRoute.at = Date.now(); qpRoute.err = "";
          return pr;
        } catch (e) {
          qpFails++; qpHoldUntil = Date.now() + Math.min(900000, 120000 * Math.pow(2, qpFails - 1));
          qpRoute.mode = "fallback"; qpRoute.at = Date.now(); qpRoute.err = (e && e.message) || "proxy unreachable";
          // fall through: this same request goes to the Cloudflare Worker
        }
      } else if (proxy) { qpRoute.mode = "fallback"; }
      else if (qpRoute.mode !== "worker") { qpRoute.mode = "worker"; qpRoute.err = ""; }
    }
    if (url.startsWith("/api/")) {
      // Quota hold covers POSTs too (AI call/config, bg, recording) so a hit limit
      // isn't hammered by retries; the kill switch always goes through.
      const exempt = url.startsWith("/api/klive/kill");
      if (!exempt && window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil) return new Response(JSON.stringify({error:"Cloudflare limit — running local-only, retrying later"}), {status:429, headers:{"Content-Type":"application/json"}});
      countReq();
      const r0 = await real(input, opts);
      if (r0.status === 429 && !exempt) {
        // Exponential quota hold (5m doubling, cap 60m); toast once per
        // day max — after that, silent tile/health warning only.
        window.__lpQuotaFails = (window.__lpQuotaFails || 0) + 1;
        window.__lpQuotaUntil = Date.now() + Math.min(3600000, 300000 * Math.pow(2, window.__lpQuotaFails - 1));
        let toasted = false;
        try { toasted = localStorage.getItem("lp_quota_toast_day") === reqDayKey(); } catch(e) {}
        if (!toasted) { try { localStorage.setItem("lp_quota_toast_day", reqDayKey()); } catch(e) {}
          setTimeout(() => { try { toast("Cloudflare limit hit — running local-only (Coinbase + model). Worker features retry later; daily limit resets 7 PM EST."); } catch(e){} }, 500); }
      } else if (r0.ok) { window.__lpQuotaFails = 0; }
      return r0;
    }
    const key = url.includes("api.exchange.coinbase.com") ? "cb" : null;
    if (!key) return real(input, opts);
    const h = hold[key] || (hold[key] = {until: 0, wait: 0});
    if (Date.now() < h.until) return new Response("rate limited", {status: 429});
    const r = await real(input, opts);
    if (r.status === 429) { h.wait = Math.min(h.wait * 2 || 5000, 60000); h.until = Date.now() + h.wait; }
    else if (r.ok) h.wait = 0;
    return r;
  };
})();
window.__lpErr = (status, ctx) => {
  const c = ctx ? ctx + ": " : "";
  if (status === 429 && ctx && /kalshi/i.test(ctx))
    return c + "Kalshi rate limited (429) — too many quote requests, backing off; this is NOT the Cloudflare Worker limit (429)";
  if (status === 429 && ctx && /coinbase/i.test(ctx))
    return c + "Coinbase rate limited (429) — backing off (429)";
  const map = {400:"bad request — something sent was invalid",401:"unauthorized — access token missing or doesn't match Worker TOKEN secret",403:"forbidden — blocked (kill switch, caps, or permissions)",404:"not found — wrong address, or this feature needs the Cloudflare Worker (not GitHub Pages)",408:"timed out — server took too long, try again",409:"conflict — already done or duplicate",422:"rejected — values out of allowed range",429:"rate limited — too many requests (if this is the Worker, its daily limit resets 7 PM EST)",500:"server error — Worker crashed, check Cloudflare logs",502:"bad gateway — upstream (Kalshi/Coinbase/AI) unreachable",503:"service unavailable — provider overloaded, try again shortly",504:"gateway timeout — upstream too slow",522:"Cloudflare can't reach the Worker — try again shortly"};
  return c + (map[status] || "request failed") + " (" + status + ")";
};
window.__lpErrMsg = (e, ctx) => { const m = (e && e.message) || String(e || "");
  if (/nativePromise|Capacitor|is not a function/i.test(m)) return (ctx ? ctx + ": " : "") + "app connection hiccup — retrying automatically; if it persists, update the app";
  if (/failed to fetch|networkerror|load failed/i.test(m)) return (ctx ? ctx + ": " : "") + "couldn't reach the server — offline, wrong site (use workers.dev), or token pasted with spaces";
  if (/Kalshi direct HTTP 429/i.test(m)) return (ctx ? ctx + ": " : "") + "Kalshi rate limited (429) on the direct device route — backing off; not the Cloudflare limit";
  if (/unexpected token|not valid json/i.test(m)) return (ctx ? ctx + ": " : "") + "server sent a non-JSON error page (often Cloudflare 429 limit or wrong address)";
  if (/quota/i.test(m)) return "browser storage full — export a backup, then clear old data";
  return m || "unknown error"; };
const WINDOW = 900, KEY = "btc15_paper_v1", WKEY = "btc15_wallets_v1", PKEY = "btc15_profile_v1", VKEY = "btc15_view_v1", START = 1000, SCHEMA_VERSION = 2;
const $ = (s) => document.querySelector(s);
const nowS = () => Date.now() / 1000;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
// Projected Worker requests/day from send timestamps: last-hour rate once the
// session is 10+ minutes old, else null (too early to project honestly).
function reqEstimate(times, nowMs, startMs) {
  if (!times || nowMs - startMs < 600000) return null;
  const recent = times.filter((t) => nowMs - t < 3600000).length;
  const spanH = Math.min(1, (nowMs - startMs) / 3600000);
  return Math.round(recent / spanH * 24);
}
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const fmt$ = (n, d = 2) => (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString(undefined, {minimumFractionDigits: d, maximumFractionDigits: d});
/* lp-chart-pure:start — extracted verbatim by synthetic tests */
// Deterministic 12h clock (WebView locale formatting mixed AM/PM on axis).
function lpFmtT(ts) {
  const d = new Date(ts * 1000); let h = d.getHours();
  const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  return h + ":" + String(d.getMinutes()).padStart(2, "0") + " " + ap;
}
// Robust y-range: 2nd–98th percentile of visible prices (single spike/gap
// artifacts can't blow out the axis), always including anchors. Zooming
// out (yz<1) widens toward the full range so extremes stay reachable.
function lpRobustRange(values, anchors, yz) {
  const vs = (values || []).filter(v => isFinite(v) && v > 0).slice().sort((a, b) => a - b);
  const anch = (anchors || []).filter(v => isFinite(v) && v > 0);
  if (!vs.length) return anch.length ? [Math.min(...anch), Math.max(...anch)] : [0, 1];
  const q = (f) => vs[Math.min(vs.length - 1, Math.max(0, Math.floor(f * vs.length)))];
  let lo = q(0.02), hi = q(0.98);
  if (yz != null && yz < 1) { // user zoomed out: blend toward full range
    const k = Math.min(1, 1 - yz);
    lo = lo + (vs[0] - lo) * k; hi = hi + (vs[vs.length - 1] - hi) * k;
  }
  for (const a of anch) { lo = Math.min(lo, a); hi = Math.max(hi, a); }
  if (!(hi > lo)) { hi = lo * 1.001 + 1; }
  return [lo, hi];
}
// Grade labels: only the latest few draw; the rest collapse to "+N more".
function lpGradeLabels(hist, t0, t1, maxShow) {
  const vis = (hist || []).filter(f => f && f.res && f.for + 900 >= t0 && f.for <= t1)
    .slice().sort((a, b) => a.for - b.for);
  const show = vis.slice(-(maxShow || 3));
  return {show: new Set(show.map(f => f.for)), hidden: vis.length - show.length};
}
// A preserved partial forecast whose anchor/end price has drifted far from
// live is stale: keep it for grading, never draw it as current remainder.
function lpForecastStale(f, open, price) {
  if (!f || f.for !== open || !f.partial || !(price > 0)) return false;
  const end = f.candles && f.candles.length ? f.candles[f.candles.length - 1].c : null;
  const anchor = +f.anchor || null;
  return !!((anchor && Math.abs(price / anchor - 1) > 0.0035) ||
            (end && Math.abs(price / end - 1) > 0.005));
}
// Chart time window. "Window" (15) is current window + next-window forecast
// only: base span <=31m and zoom-out/pan are clamped so it can NEVER show
// hours of old segments (v56 screenshot: Window spanned 3:44-5:35 PM after
// a pinch zoom-out persisted). Longer ranges keep their base span.
function lpChartWindow(range, open, close, now, ghost, zoom, pan) {
  let b0, b1, maxSpan = Infinity, minSpan = 120;
  if (range === 5) { b0 = now - 300; b1 = now + 25; maxSpan = 660; minSpan = 120; }
  else if (range === 15) { b0 = open - 60; b1 = close + Math.max(25, ghost || 0); maxSpan = 1920; minSpan = 240; }
  else { // 60/180/360/720/1440/2880: span the SELECTED range ending at now
    // (v58 bug: 1h ended at close+ghost ~20m future, and uncapped zoom-in
    // shrank it to ~8m, so "1 hour" showed 5:56-6:04 with the live label
    // detached from the line end).
    b0 = now - range * 60; b1 = now + 60; minSpan = range * 15; // zoom-in floor: >=1/4 of range
  }
  const base = b1 - b0;
  const zMin = isFinite(maxSpan) ? base / maxSpan : 0.25;
  const zMax = Math.max(zMin, base / minSpan);
  const z = Math.min(zMax, Math.max(zMin, zoom || 1));
  const span = base / z;
  // pan = seconds right edge sits left of base right edge; clamp view inside
  // [b0-60, b1+60] for capped ranges so old history can't creep back in.
  let panEff = pan || 0;
  panEff = Math.max(-60, Math.min(base - span + 60, panEff));
  const t1 = b1 - panEff, t0 = t1 - span;
  return {t0, t1, span, base, zoom: z, pan: panEff, b0, b1};
}
// Dedupe stitched chart points by timestamp (highest source priority wins:
// live tick > candle close > saved-window path) and split into segments.
// Breaks: >90s time gap OR >0.35% price jump. Root cause of v56 segment
// jumps: saved paths + candle closes + ticks were concatenated with
// duplicate/near-duplicate timestamps at different levels, then connected
// (or half-connected) across suspension gaps.
function lpChartSegments(pts) {
  const byT = new Map();
  for (const q of (pts || [])) {
    if (!q || !isFinite(+q[0]) || !(+q[1] > 0)) continue;
    const t = Math.round(+q[0]), pri = q[2] || 0, cur = byT.get(t);
    if (!cur || pri >= cur[2]) byT.set(t, [t, +q[1], pri]);
  }
  const sorted = [...byT.values()].sort((a, b) => a[0] - b[0]);
  const segments = [], breaks = [];
  let seg = [];
  for (const q of sorted) {
    const prev = seg[seg.length - 1];
    if (prev) {
      const dt = q[0] - prev[0], jump = Math.abs(Math.log(q[1] / prev[1]));
      if (dt > 90 || jump > 0.0035) {
        breaks.push({from: prev[0], to: q[0], dt, jumpPct: (q[1] / prev[1] - 1) * 100,
                     kind: dt > 90 ? "gap" : "jump"});
        if (seg.length) segments.push(seg);
        seg = [];
      }
    }
    seg.push([q[0], q[1]]);
  }
  if (seg.length) segments.push(seg);
  return {segments, breaks, points: sorted.map(q => [q[0], q[1]])};
}
// Cap a live-remainder forecast's cumulative move so its end stays within
// 0.35% of live price (vol-scaled below that). Scales closes in log space
// from the anchor; wick offsets preserved. Preserved forecasts untouched.
function lpClampRemainder(candles, anchor, secondsLeft, sigmaPerSec) {
  if (!Array.isArray(candles) || !candles.length || !(anchor > 0)) return candles;
  const volCap = (sigmaPerSec > 0 && secondsLeft > 0)
    ? sigmaPerSec * Math.sqrt(secondsLeft) * 2.5 : 0.0035;
  const cap = Math.min(0.0035, Math.max(0.0012, volCap));
  const end = candles[candles.length - 1].c;
  const move = Math.log(end / anchor);
  if (!isFinite(move) || Math.abs(move) <= cap) return candles;
  const f = cap / Math.abs(move);
  return candles.map(c => {
    const nc = anchor * Math.exp(Math.log(c.c / anchor) * f);
    const no = anchor * Math.exp(Math.log(c.o / anchor) * f);
    return Object.assign({}, c, {o: no, c: nc,
      h: Math.max(no, nc) * (c.h / Math.max(c.o, c.c)),
      l: Math.min(no, nc) * (c.l / Math.min(c.o, c.c))});
  });
}
// Window-view y-axis: snap when the smoothed axis is far wider than the
// visible-data target (old extremes must not compress current action).
function lpFitAxisWindow(curMin, curMax, tl, th, windowView) {
  if (curMin == null || curMax == null) return [tl, th];
  if (windowView && (curMax - curMin) > (th - tl) * 2.5) return [tl, th];
  return [tl < curMin ? tl : curMin + (tl - curMin) * 0.12,
          th > curMax ? th : curMax + (th - curMax) * 0.12];
}
// Forecast candle grade markers (v60): one mark per completed forecast
// minute. Actual close comes from actualByT[candle.t] when live-grading
// the current window, else derived from stored res.candleErrs
// (err% = (forecast-actual)/actual*100). wrong = |err%| >= tolerance(i),
// same rule as wrongCandleCount. Marks only; no per-candle text.
function lpForecastGradeMarks(f, actualByT, tolFor, now) {
  if (!f || !Array.isArray(f.candles)) return [];
  const errs = f.res && Array.isArray(f.res.candleErrs) ? f.res.candleErrs : null;
  const marks = [];
  f.candles.forEach((c, j) => {
    if (!c || !isFinite(c.t) || !(c.c > 0)) return;
    if (now != null && c.t + 60 > now) return; // minute not complete yet
    const i = Math.round((c.t - f.for) / 60); // minute index 0..14
    if (i < 0 || i > 14) return;
    let actual = actualByT ? +actualByT[c.t] : NaN, err = null;
    if (actual > 0) err = (c.c - actual) / actual * 100;
    else if (errs && Number.isFinite(errs[i])) {
      err = errs[i];
      actual = c.c / (1 + err / 100);
    } else return;
    const tol = tolFor ? +tolFor(i) : 0.03;
    marks.push({i, t: c.t, fc: c.c, o: c.o, h: c.h, l: c.l,
      actual, errPct: err, tolPct: tol, wrong: Math.abs(err) >= tol});
  });
  return marks;
}
/* lp-chart-pure:end */
/* lp-timing-pure:start — auto entry timing (v59), extracted by tests */
// Backtest honesty (2026-12-23): 12mo Coinbase candles, favored side at
// fair+3c costs, pw>=55%: entry 14m left win 63% -$0.021/contract, 11m
// 72% -$0.017, 8m 78% -$0.005, 5m 84% +$0.004, 2m 90% +$0.013. Saved
// windows (n~100/bucket, no real quotes) leaned the other way. Earlier is
// NOT inherently more profitable — edge vs the quote is what pays. Early
// mode therefore probes small only on larger edge and adds on persistence;
// it never lowers min edge or caps.
function lpEntryTiming(o) {
  o = o || {};
  const timing = ["early", "late"].includes(o.timing) ? o.timing : "balanced";
  const left = o.left != null ? o.left : 900;
  const edge = o.edgeC != null ? o.edgeC : 0, minEdge = o.minEdge != null ? o.minEdge : 3;
  const pw = o.pwPct != null ? o.pwPct : 0, count = o.count || 0;
  const goFor = o.goForS || 0, guard = Math.max(10, o.minLeftGuard != null ? o.minLeftGuard : 45);
  const mm = Math.floor(left / 60), ss = String(Math.round(left % 60)).padStart(2, "0");
  if (left < guard) return {allow: false, probe: false, stakeFrac: 0, nextEvalS: null,
    why: "inside your " + guard + "s min-time guard (" + mm + ":" + ss + " left) — next window"};
  if (left < 120 && !(edge >= minEdge + 4 && pw >= 80))
    return {allow: false, probe: false, stakeFrac: 0, nextEvalS: null,
      why: "last 2m: needs edge ≥" + (minEdge + 4) + "¢ and win ≥80% (now " + edge.toFixed(1) + "¢/" + Math.round(pw) + "%) — no chasing"};
  if (timing === "late" && left > 360)
    return {allow: false, probe: false, stakeFrac: 0, nextEvalS: Math.round(left - 360),
      why: "Late timing: entries open at 6:00 left (" + mm + ":" + ss + " now)"};
  if (timing === "early" && left > 540 && count === 0) {
    if (edge < minEdge + 2)
      return {allow: false, probe: false, stakeFrac: 0, nextEvalS: 15,
        why: "Early probe needs edge ≥" + (minEdge + 2) + "¢ in first 6m (now " + edge.toFixed(1) + "¢)"};
    return {allow: true, probe: true, stakeFrac: 0.4, nextEvalS: null,
      why: "early probe (40% stake) — edge " + edge.toFixed(1) + "¢ with " + mm + ":" + ss + " left"};
  }
  if (timing === "early" && count > 0 && left > 540 && goFor < 60 && edge < minEdge + 3)
    return {allow: false, probe: false, stakeFrac: 0, nextEvalS: Math.max(5, 60 - goFor),
      why: "probe placed — add only if edge persists 60s or grows (GO for " + Math.round(goFor) + "s)"};
  if (timing === "balanced" && left > 720 && edge < minEdge + 1.5)
    return {allow: false, probe: false, stakeFrac: 0, nextEvalS: Math.round(left - 720),
      why: "first 3m is noisy: Balanced needs edge ≥" + (minEdge + 1.5) + "¢ early (now " + edge.toFixed(1) + "¢)"};
  return {allow: true, probe: false, stakeFrac: 1, nextEvalS: null,
    why: timing + " entry — edge " + edge.toFixed(1) + "¢ with " + mm + ":" + ss + " left"};
}
// Edge velocity from the ask tape: cents/minute the ask is moving toward us
// (positive = getting cheaper). Used only to explain/confirm, never to
// override min edge.
function lpEdgeVelocity(tape, now) {
  const xs = (tape || []).filter(x => x && now - x.t <= 90);
  if (xs.length < 2) return 0;
  const a = xs[0], b = xs[xs.length - 1], dt = b.t - a.t;
  return dt > 5 ? (a.c - b.c) / dt * 60 : 0;
}
/* lp-timing-pure:end */
/* lp-fill-pure:start — realistic paper fills (v58), extracted by tests */
// Why paper flattered reality (2026-12-23 lesson): entry at raw ask (or
// model price when Kalshi stale/offline, "fresh" = 30s), exit at raw bid
// (or model-1c), no slippage, no spread/depth check, full-size fills at
// any size, scalp goal checked against bid with zero friction. Real book:
// you buy the ask, you sell the bid, spread+fees+slippage eat thin scalps.
function lpFeeFor(n, c) { const p = c / 100; return Math.ceil(0.07 * n * p * (1 - p) * 100 - 1e-9) / 100; }
function lpSlipC(slipC, left) {
  const base = Math.max(0, Math.min(5, +slipC || 0));
  return base + (left != null && left < 120 ? 1 : 0); // late window: thinner book
}
function lpSpreadCapC(left) { return left < 120 ? 3 : left < 300 ? 5 : 10; }
// quote: {bid, ask, ageS, source: "kalshi"|"model", askSize, bidSize}
function lpFillCheck(o) {
  o = o || {};
  const q = o.quote || {}, left = o.left != null ? o.left : 900;
  const spread = (q.ask != null && q.bid != null) ? q.ask - q.bid : null;
  if (!o.realistic) return {ok: true, simulated: false, legacy: true, spread,
    reason: "legacy optimistic fills"};
  const stale = q.source !== "kalshi" || q.ageS == null || q.ageS > 10 ||
    q.ask == null || q.bid == null;
  if (stale) {
    if (o.auto) return {ok: false, simulated: true, spread,
      reason: "quote " + (q.source === "kalshi" ? "stale " + Math.round(q.ageS || 0) + "s" : "model-priced") +
        " — realistic auto fills wait for a fresh Kalshi quote"};
    return {ok: true, simulated: true, spread,
      reason: "simulated — quote " + (q.source === "kalshi" ? "stale" : "model-priced") +
        ", excluded from headline P&L"};
  }
  const cap = lpSpreadCapC(left);
  if (spread != null && spread > cap)
    return {ok: false, simulated: false, spread, spreadCap: cap,
      reason: "spread " + spread.toFixed(0) + "¢ wider than " + cap + "¢ cap" +
        (left < 120 ? " in last 2 minutes" : "") + " — no realistic fill"};
  return {ok: true, simulated: false, spread, spreadCap: cap, reason: "fresh Kalshi quote"};
}
function lpEntryFill(o) {
  o = o || {};
  const slip = o.realistic ? lpSlipC(o.slipC, o.left) : 0;
  const price = Math.max(1, Math.min(99, Math.round(o.ask + slip)));
  let n = Math.floor(o.stake / (price / 100) + 1e-9);
  let partial = false;
  if (o.realistic && o.askSize != null && isFinite(o.askSize) && o.askSize >= 0 &&
      n > Math.floor(o.askSize)) { n = Math.floor(o.askSize); partial = true; }
  const feeOn = o.feeOn !== false;
  while (n > 1 && n * price / 100 + (feeOn ? lpFeeFor(n, price) : 0) > o.stake + 1e-9) n--;
  if (n < 1) return {ok: false, price, slip, n: 0, partial,
    reason: partial ? "ask depth too thin for 1 contract" : "stake too small"};
  const cost = n * price / 100, fee = feeOn ? lpFeeFor(n, price) : 0;
  return {ok: true, price, slip, n, cost, fee, partial,
    leftover: Math.max(0, o.stake - cost - fee)};
}
function lpExitFill(o) {
  o = o || {};
  let slip = o.realistic ? lpSlipC(o.slipC, o.left) : 0;
  let thin = false;
  if (o.realistic && o.bidSize != null && isFinite(o.bidSize) && o.n != null &&
      o.bidSize < o.n) { slip += 1; thin = true; } // size exceeds visible bid depth
  const price = Math.max(0, Math.min(99, Math.round(o.bid - slip)));
  const fee = (o.feeOn !== false && price > 0) ? lpFeeFor(o.n || 0, price) : 0;
  return {price, slip, fee, thin};
}
// Scalp goal is a NET sell-price target: bid must cover goal + exit slippage.
function lpScalpHit(o) {
  o = o || {};
  if (o.goal == null || o.bid == null) return false;
  return lpExitFill(o).price >= o.goal;
}
/* lp-fill-pure:end */
const fmtT = lpFmtT;
const pctDisp = (x) => Math.min(99, Math.max(1, Math.round(x * 100))); // display cap; raw grading unchanged
// Cloud recorder sync: explicit ST.cloudRecSync wins; default OFF in the
// Android app (native recorder + local sync cover it), ON on web.
function cloudRecOn() {
  try {
    if (typeof ST !== "undefined" && ST.cloudRecSync != null) return !!ST.cloudRecSync;
    return !(window.__lpNative && window.__lpNative.native);
  } catch (e) { return true; }
}
window.__lpCloudRecOn = cloudRecOn;
const sgn$ = (n) => (n >= 0 ? "+" : "-") + "$" + Math.abs(n).toFixed(2);

// ---------- Multi-Wallet Account System (backward compatible with btc15_paper_v1) ----------
function loadLegacy() {
  try { const j = JSON.parse(localStorage.getItem(KEY)); if (j && Array.isArray(j.pos)) return j; } catch (e) {}
  return {balance: START, pos: [], nid: 1};
}
function loadWallets() {
  try {
    const w = JSON.parse(localStorage.getItem(WKEY));
    if (w && Array.isArray(w.list) && w.list.length && w.activeId) {
      if (!w.schemaVersion || w.schemaVersion < SCHEMA_VERSION) {
        w.schemaVersion = SCHEMA_VERSION;
        w.list.forEach(item => { if (item.data && !Array.isArray(item.data.pos)) item.data.pos = []; });
        localStorage.setItem(WKEY, JSON.stringify(w));
      }
      return w;
    }
  } catch (e) {}
  const legacy = loadLegacy();
  const initial = {
    schemaVersion: SCHEMA_VERSION,
    activeId: "main",
    list: [
      {id: "main", name: "Main Paper", data: legacy},
      {id: "auto_test", name: "Auto Trader Test", data: {balance: START, pos: [], nid: 1}}
    ]
  };
  try { localStorage.setItem(WKEY, JSON.stringify(initial)); } catch (e) {}
  return initial;
}
let W = loadWallets();
let activeWallet = W.list.find(x => x.id === W.activeId) || W.list[0];
let A = activeWallet.data;

let _storageWarned = false;
function warnStorage(e) {
  if (_storageWarned) return;
  _storageWarned = true;
  setTimeout(() => { _storageWarned = false; }, 10000);
  try { toast("Storage full or blocked — export a backup (" + (e && e.name ? e.name : "error") + ")"); } catch (_) {}
}
const save = () => {
  activeWallet.data = A;
  W.schemaVersion = SCHEMA_VERSION;
  try {
    localStorage.setItem(WKEY, JSON.stringify(W));
    if (activeWallet.id === "main") localStorage.setItem(KEY, JSON.stringify(A));
  } catch (e) { warnStorage(e); }
};

// Local single-user profile & webhook preferences
const loadProfile = () => {
  const def = {name: "Solo Trader", webhookUrl: "", webhookOn: false, aiEndpoint: "", aiModel: "gpt-4o-mini", aiApiKey: "", aiOn: false, aiAutoPoll: false};
  try { const p = JSON.parse(localStorage.getItem(PKEY)); if (p) return Object.assign(def, p); } catch (e) {}
  return def;
};
let PROF = loadProfile();
const saveProf = () => { try { localStorage.setItem(PKEY, JSON.stringify(PROF)); } catch (e) { warnStorage(e); } };

const SKEY = "btc15_settings_v1";
const ST = Object.assign({kalshiMode: "optional", quoteProxyUrl: "", quoteProxyMode: "", quoteProxyUrlSupabase: "", quoteProxyUrlHome: "", showCalls: true, showPat: true, look: "auto", minN: 8, confirmSell: true, vibrate: true, wake: true, startBal: 1000, pats: {}, showBoard: true, showTell: true, minEdge: 3, auto: false, autoMax: 6, autoDip: 0, autoCooldown: 12, autoMinLeft: 45, autoMode: "signal", autoSL: 0, autoTrail: 0, autoTrailSteps: 0, autoRev: 0, autoTP: 0, autoTrendMin: 3, autoLateSec: 150, autoLateProb: 80, autoGuard: true, autoGuardZ: 0.5, autoStopWait: true, useHist: true, autoMinPw: 0, autoStakePct: 0, stakeUsd: 10, autoAiMode: "off", autoTiming: "balanced", autoMinLeftGuard: 45, autoAiConf: 60, autoAiAccGate: true, autoAiAccMin: 45, autoAiAccN: 5, useCalib: true, memFrom: 0, fps: 30, bgUrl: "", bgDim: 45, bgBlur: 0, bgFit: "cover", cardAlpha: 100, cc: false, arrowUp: "#2ee59d", arrowDn: "#ff5a5f", arrowFontColor: "#ffffff", lineColor: "#ffffff", strikeColor: "#f7931a", gridColor: "#1c2733", axisColor: "#8593a3", tagText: "#081018", arrowSize: 100, arrowFont: 11, fillAlpha: 24, axisSize: 11, strikeWidth: 1.5, strikeStyle: "dash", arrowLabel: false, showMom: true, momZ: 1.5, autoMomBlock: false, ghost: true, ghostMin: 15, ghostColor: "#b388ff", ghostFit: false, showWrongCandles: true, showForecastGrades: true, showForecaster: true, wcThreshold: 0.03, learnCandles: true, learnHalf: 8, chartLabels: "full",
  aiBlendPath: true, aiBlendPathExplicit: false,
  showWhale: true, whale: 500000, collapsed: {},
  theme: "midnight", upColor: "#2ee59d", dnColor: "#ff5a5f", accentColor: "#f7931a",
  chartType: "area", chartStrike: true, chartGrid: true, chartMarkers: true, chartWidth: 2, chartHeight: 300,
  dailyLossOn: false, dailyLossLimit: 50, tradeCooldownOn: true, activeTradeLimitOn: true, maxOpenPos: 0, lossStreakN: 0, lossStreakMin: 15, cooldownUntil: 0,
  showAuto: true, showCoach: true, showAI: true, compactMod: false, startCollapsed: false, patConf: true, showKdiff: true, autoTape: true, whaleChips: true,
  crosshair: true, winShade: true, ocMarks: true, uiCustom: false,
  candleUp: "#2ee59d", candleDn: "#ff5a5f", winShadeColor: "#8593a3", crosshairColor: "#ffffff",
  bgColor: "", cardColor: "", txtColor: "", mutColor: "", borderColor: "", sideColor: "", btnUpColor: "", btnDnColor: "",
  reduceMotion: false, fcTrustGate: true, fcTrustMin: 50, fcEnsemble: true, alertsOn: false, alertStrike: true, alertFlip: true, reqBudgetOn: true, leaderPoll: true, settleAvg: true, backtestStake: 10, showCone: true, showSaw: true, showPred: true, patBlend: true, tilt: 0.5, localModel: true, localModelExplicit: false, localModelOverlay: true, localModelOverlayExplicit: false, localModelSensitivity: 1, localModelBlendCap: 25, localModelMinConf: 60, perfRange: "30d", realisticFills: true, slipC: 1}, (() => { try { return JSON.parse(localStorage.getItem(SKEY)) || {}; } catch (e) { return {}; } })());
if (!["optional", "required", "off"].includes(ST.kalshiMode)) ST.kalshiMode = "optional";
if (!["off", "confirm", "veto", "required"].includes(ST.autoAiMode)) ST.autoAiMode = "off";
// v47 quote-proxy choice: infer mode for pre-v47 settings that only had a URL.
if (!["off", "supabase", "home"].includes(ST.quoteProxyMode))
  ST.quoteProxyMode = ST.quoteProxyUrl ? (/supabase\.co/i.test(ST.quoteProxyUrl) ? "supabase" : "home") : "off";
if (ST.quoteProxyMode === "supabase" && !ST.quoteProxyUrlSupabase) ST.quoteProxyUrlSupabase = ST.quoteProxyUrl || "";
if (ST.quoteProxyMode === "home" && !ST.quoteProxyUrlHome) ST.quoteProxyUrlHome = ST.quoteProxyUrl || "";
let curView = (() => { try { return localStorage.getItem(VKEY) || "home"; } catch (e) { return "home"; } })();
function saveST() { try { localStorage.setItem(SKEY, JSON.stringify(ST)); } catch (e) { warnStorage(e); } }
// v53 default-on migration: a persisted false with no explicit-set marker came
// from an uninitialized control/import, not a user choice -> restore default ON.
// Only a toggle the user actually flipped (marker true) can keep these off.
(function migrateDefaultOn() {
  let changed = false;
  [["localModel","localModelExplicit"],["localModelOverlay","localModelOverlayExplicit"],
   ["aiBlendPath","aiBlendPathExplicit"]].forEach(([k, m]) => {
    if (!ST[m] && ST[k] === false) { ST[k] = true; changed = true; }
  });
  if (changed) saveST();
})();
// One-time migration: only replace the untouched old defaults, never user-customized values.
if (!ST.autoFreqUpgrade) {
  if (ST.autoMax === 4) ST.autoMax = 6;
  if (ST.autoDip === 2) ST.autoDip = 0;
  if (ST.autoCooldown === 25) ST.autoCooldown = 12;
  ST.autoFreqUpgrade = true; saveST();
}
function setView(v) {
  if (!["home","trade","journal","plugins","settings","account"].includes(v)) v = "home";
  curView = v;
  try { localStorage.setItem(VKEY, v); } catch (e) {}
  document.querySelectorAll(".view").forEach(el => el.classList.toggle("active", el.id === "view-" + v));
  document.querySelectorAll("[data-view]").forEach(b => b.classList.toggle("on", b.dataset.view === v));
  if (v === "journal") renderJournal();
  if (v === "plugins") renderPlugins();
  if (v === "account") renderAccount();
  if (v === "home") renderHome();
  window.scrollTo(0, 0);
}
document.addEventListener("click", (e) => {
  const vb = e.target.closest("[data-view]");
  if (vb) { setView(vb.dataset.view); return; }
  const gb = e.target.closest("[data-go]");
  if (gb) { setView(gb.dataset.go); return; }
  const mb = e.target.closest("[data-modal]");
  if (mb) { $("#" + mb.dataset.modal).classList.add("open"); return; }
  const cb = e.target.closest("[data-close]");
  if (cb) { $("#" + cb.dataset.close).classList.remove("open"); return; }
  const tm = e.target.closest("[data-toast-msg]");
  if (tm) { toast(tm.dataset.toastMsg); return; }
  const fc = e.target.closest("[data-fc-compare]");
  if (fc) {
    FC_COMPARE = !FC_COMPARE;
    try { localStorage.setItem("btc15_fc_compare", FC_COMPARE ? "1" : "0"); } catch (e) {}
    fc.setAttribute("aria-pressed", FC_COMPARE);
    fc.classList.toggle("on", FC_COMPARE);
    dirty = true;
    return;
  }
});
document.querySelectorAll(".modal-bg").forEach(bg => bg.addEventListener("click", (e) => { if (e.target === bg) bg.classList.remove("open"); }));

// ---------- state ----------
const S = {price: null, disp: null, ticks: [], candles: [], sigma: 7e-5, open: null, close: null,
           strike: null, strikeSrc: "", lastTickAt: 0, wsOk: false, range: 15, tab: "open", jFilter: "all", jSearch: ""};
let dirty = true, lastCandleFetch = 0;
let FC_COMPARE = false;
try { FC_COMPARE = localStorage.getItem("btc15_fc_compare") === "1"; } catch (e) {}
const DBG = {errors: [], candleErr: "", candleAt: 0, candleTry: 0, candleBusy: false, matchCount: 0, lastMatchAt: 0, wsErr: ""};
function logErr(where, e) {
  const msg = e && e.message ? e.message : String(e || "unknown error");
  DBG.errors.unshift({t: nowS(), where, msg}); DBG.errors = DBG.errors.slice(0, 8);
  try { console.warn("[btc15]", where, e); } catch (x) {}
}
window.addEventListener("error", (e) => logErr("window", e.message || e.error || "script error"));
window.addEventListener("unhandledrejection", (e) => logErr("promise", e.reason || "unhandled rejection"));
const AUTO_TAPE = {UP: [], DOWN: []};
let autoLastEntry = 0, autoLastWindow = null;

// ---------- Kalshi public market data ----------
// Kalshi is support data only. Browser-direct Kalshi calls are blocked by CORS/Origin handling,
// so hosted builds ask the same-origin Worker proxy; optional mode falls back to Coinbase/model.
const KAPI = "/api/kalshi";
const kalshiMode = () => ["optional", "required", "off"].includes(ST.kalshiMode) ? ST.kalshiMode : "optional";
const kalshiOff = () => kalshiMode() === "off";
const kalshiRequired = () => kalshiMode() === "required";
const K = {m: null, at: 0, ok: false, err: ""}, AN = new Map(), busy = new Set(), W_MODEL = 0.5;
const kc = (d) => { const v = parseFloat(d); return isFinite(v) ? v * 100 : null; };
function applyStrike(strike, src) {
  if (!(strike > 0)) return false;
  const changed = S.strike !== strike || S.strikeSrc !== src;
  S.strike = strike; S.strikeSrc = src;
  if (changed) {
    for (const q of A.pos) {
      if (q.status === "open" && q.close === S.close && q.strike !== strike) {
        q.strike = strike; q.strikeSrc = src;
      }
    }
    save(); dirty = true;
  }
  return changed;
}
let kalshiBusy = false, lastKalshiAt = 0;
async function loadKalshi(force) {
  if (document.hidden) return;
  if (!force && Date.now() - lastKalshiAt < 4000) return; // coalesce boot/roll/resume bursts
  lastKalshiAt = Date.now();
  if (kalshiOff()) { K.ok = false; K.err = "Off"; return; }
  if (kalshiBusy) return;
  kalshiBusy = true;
  try {
    const r = await fetch(KAPI + "/markets?series_ticker=KXBTC15M&status=open&limit=2");
    if (!r.ok) throw new Error(window.__lpErr(r.status));
    const d = await r.json(), now = nowS();
    const ms = (d.markets || []).map((m) => ({t: m.ticker, open: Date.parse(m.open_time) / 1000, close: Date.parse(m.close_time) / 1000, strike: parseFloat(m.floor_strike),
      yb: kc(m.yes_bid_dollars), ya: kc(m.yes_ask_dollars), nb: kc(m.no_bid_dollars), na: kc(m.no_ask_dollars),
      ybs: parseFloat(m.yes_bid_size_fp), yas: parseFloat(m.yes_ask_size_fp), nbs: parseFloat(m.no_bid_size_fp), nas: parseFloat(m.no_ask_size_fp)}))
      .filter((m) => m.close > now && m.open <= now + 1).sort((a, b) => a.close - b.close);
    if (!ms.length) { K.ok = false; K.err = "No open KXBTC15M market"; return; }
    K.m = ms[0]; K.at = now; K.ok = true; K.err = "";
    if (S.close != null && Math.abs(K.m.close - S.close) < 5 && K.m.strike > 0) applyStrike(K.m.strike, "kalshi");
  } catch (e) { K.ok = false; K.errRaw = e && e.message ? e.message : "Kalshi request blocked"; K.err = window.__lpErrMsg(e, "Kalshi feed unreachable, retrying"); logErr("kalshi-feed", e); }
  finally { kalshiBusy = false; }
}
const kFresh = (now) => K.ok && K.m && now - K.at < 30 && S.close != null && Math.abs(K.m.close - S.close) < 5;
function askC(side, m) {
  if (kFresh(nowS())) { const a = side === "UP" ? K.m.ya : K.m.na; if (a != null && a >= 1 && a <= 99) return Math.round(a); }
  const u = cents(m.p); return side === "UP" ? u : 100 - u;
}
// v58 realistic fills: one quote snapshot for fill decisions + journal.
const realisticOn = () => ST.realisticFills !== false;
function quoteFor(side, m, now) {
  now = now || nowS();
  const sameWin = K.m && S.close != null && Math.abs(K.m.close - S.close) < 5;
  if (K.ok && sameWin) {
    const up = side === "UP";
    const bid = up ? K.m.yb : K.m.nb, ask = up ? K.m.ya : K.m.na;
    if (bid != null && ask != null) return {bid: Math.round(bid), ask: Math.round(ask),
      bidSize: up ? K.m.ybs : K.m.nbs, askSize: up ? K.m.yas : K.m.nas,
      ageS: Math.max(0, now - K.at), source: "kalshi"};
  }
  const u = cents(m.p), ask = side === "UP" ? u : 100 - u;
  return {bid: Math.max(0, ask - 2), ask, bidSize: null, askSize: null,
    ageS: K.at ? Math.max(0, now - K.at) : null, source: "model"};
}
const effAskC = (side, m, now) => { // entry price incl. slippage (display/edge)
  const q = quoteFor(side, m, now);
  return realisticOn() ? Math.min(99, q.ask + lpSlipC(ST.slipC, m.left)) : q.ask;
};

// fill the chart gap after the page was hidden: cloud-recorded ticks if available, else 1-minute candles
async function backfill() {
  const last = S.ticks.length ? S.ticks[S.ticks.length - 1][0] : 0, now = nowS();
  if (!last || now - last < 8) return;
  let add = [];
  try { const tk = cloudRecOn() ? (localStorage.getItem("btc15_rec_token") || "").trim() : ""; if (tk) { const r = await fetch("/api/ticks?since=" + last, {headers: {Authorization: "Bearer " + tk}}); if (r.ok) add = (await r.json()).map((x) => [x.t, x.p]); } } catch (e) {}
  if (!add.length) add = S.candles.filter((c) => c[0] + 60 > last && c[0] + 60 <= now - 3).flatMap((c) => [[c[0], c[1]], [c[0] + 59, c[2]]]);
  add = add.filter((x) => x[0] > last && x[0] < now - 3);
  if (!add.length) return;
  const all = S.ticks.concat(add).sort((a, b) => a[0] - b[0]), out = [];
  for (const x of all) if (!out.length || x[0] - out[out.length - 1][0] >= 0.9) out.push(x);
  S.ticks = out.slice(-3000); dirty = true;
}
function onPrice(p) {
  if (!isFinite(p)) return;
  const t = nowS();
  // Suspension discontinuity: first tick after a long gap far from the
  // last price. Mark the gap (chart breaks the line + labels it) and
  // force candle/forecast/strike refresh instead of a vertical jump
  // next to a stale pred-end.
  const prevTick = S.ticks[S.ticks.length - 1];
  if (prevTick && t - prevTick[0] > 120 && Math.abs(Math.log(p / prevTick[1])) > 0.0015) {
    S.gap = {from: prevTick[0], to: t, fromP: prevTick[1], toP: p};
    try { LIVE_REMAINDER = null; lastRemainderAt = 0; scorePastForecasts(); } catch (e) {}
    setTimeout(() => { try { resumeSync("gap"); refreshWindowPrediction(); } catch (e) {} }, 300);
  }
  S.price = p; S.lastTickAt = t;
  if (S.disp == null) S.disp = p;
  const last = S.ticks[S.ticks.length - 1];
  if (!last || t - last[0] >= 0.9) S.ticks.push([t, p]); else last[1] = p;
  if (S.ticks.length > 3000) S.ticks.splice(0, S.ticks.length - 3000);
}

// ---------- live feed: WebSocket with REST fallback ----------
let ws = null, wsTimer = null, wsRetry = 0;
function connect() {
  if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
  const old = ws; ws = null;
  if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; try { old.close(); } catch (e) {} }
  let sock;
  try { sock = new WebSocket("wss://ws-feed.exchange.coinbase.com"); } catch (e) { return scheduleReconnect(); }
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    wsRetry = 0;
    sock.send(JSON.stringify({type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker", "matches"]}));
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    try { const m = JSON.parse(ev.data); if (m.type === "ticker" && m.price) { S.wsOk = true; S.cbErr = ""; DBG.wsErr = ""; onPrice(parseFloat(m.price)); } else if (m.type === "match") onMatch(m); else if (m.type === "error") { DBG.wsErr = m.message || "Coinbase WS error"; logErr("coinbase-ws", DBG.wsErr); } } catch (e) { logErr("coinbase-ws-message", e); }
  };
  sock.onclose = sock.onerror = () => {
    if (ws !== sock) return;
    S.wsOk = false; ws = null; scheduleReconnect();
  };
}
function scheduleReconnect() {
  if (wsTimer) return;
  wsTimer = setTimeout(() => { wsTimer = null; connect(); }, Math.min(1000 * 2 ** wsRetry++, 15000));
}
async function poll() {
  if (S.wsOk && nowS() - S.lastTickAt < 5) return;
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/ticker");
    if (!r.ok) throw new Error(window.__lpErr(r.status));
    const j = await r.json();
    if (j.price) { onPrice(parseFloat(j.price)); S.cbErr = ""; }
  } catch (e) { S.cbErr = e && e.message ? e.message : "Coinbase request blocked"; }
}
const HIST = new Map();
async function loadHistCandle(close) {
  if (HIST.has(close)) return HIST.get(close);
  const run = (async () => {
    try {
      const start = new Date((close - 120) * 1000).toISOString();
      const end = new Date(close * 1000).toISOString();
      const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=" + encodeURIComponent(start) + "&end=" + encodeURIComponent(end));
      const d = await r.json();
      if (!Array.isArray(d)) return false;
      const map = new Map(S.candles.map((c) => [c[0], c]));
      for (const c of d) map.set(+c[0], [+c[0], +c[3], +c[4], +c[2], +c[1]]);
      S.candles = [...map.values()].sort((a, b) => a[0] - b[0]);
      return !!S.candles.find((c) => c[0] === close - 60);
    } catch (e) { return false; }
  })();
  HIST.set(close, run);
  return run;
}
async function loadCandles() {
  if (DBG.candleBusy) return;
  DBG.candleBusy = true; DBG.candleTry = nowS(); lastCandleFetch = DBG.candleTry;
  try {
    // Coinbase returns max 300 one-minute candles (~5h) per call. Fetch 24h in chunks:
    // recent chunk every time, older chunks only when coverage is short / stale.
    const nowSec = Math.floor(nowS());
    const oldest = S.candles.length ? S.candles[0][0] : 0;
    const needHistory = !oldest || oldest > nowSec - 47*3600;
    const chunks = needHistory ? [0,1,2,3,4,5,6,7,8,9] : [0];
    let d = [];
    for (const i of chunks) {
      if (i) await new Promise((ok) => setTimeout(ok, 250));
      const end = new Date((nowSec - i*300*60) * 1000).toISOString();
      const start = new Date((nowSec - (i+1)*300*60) * 1000).toISOString();
      const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=" + encodeURIComponent(start) + "&end=" + encodeURIComponent(end));
      if (!r.ok) { if (i === 0) throw new Error(window.__lpErr(r.status, "Coinbase candles")); break; }
      const rows = await r.json(); if (Array.isArray(rows)) d = d.concat(rows);
    }
    if (needHistory) window.__candleHistAt = nowSec;
    if (!Array.isArray(d) || !d.length) throw new Error("Coinbase candles returned no rows");
    const map = new Map(S.candles.map((c) => [c[0], c]));
    for (const c of d) if (Array.isArray(c) && c.length >= 5) map.set(+c[0], [+c[0], +c[3], +c[4], +c[2], +c[1]]);
    S.candles = [...map.values()].filter((c) => c.every(Number.isFinite)).sort((a, b) => a[0] - b[0]).slice(-3000);
    DBG.candleErr = ""; DBG.candleAt = nowS();
    const cl = S.candles.slice(-120).map((c) => c[2]);
    if (cl.length > 15) {
      const rets = [];
      for (let i = 1; i < cl.length; i++) rets.push(Math.log(cl[i] / cl[i - 1]));
      const m = avg(rets), sd = Math.sqrt(avg(rets.map((x) => (x - m) ** 2)));
      S.sigma = Math.max(sd / Math.sqrt(60), 2e-5);
    }
    if ((S.strikeSrc === "live" || S.strikeSrc === "avg") && S.open != null) {
      const c = S.candles.find((x) => x[0] === S.open);
      if (c) applyStrike(c[1], "candle");
    }
    dirty = true;
  } catch (e) {
    DBG.candleErr = e && e.message ? e.message : "Coinbase candles blocked";
    logErr("candles", e);
  } finally { DBG.candleBusy = false; }
}

// ---------- windows, model, settlement ----------
const HDB = {db: null};
(function () { try { const r = indexedDB.open("btc15_hist", 1); r.onupgradeneeded = () => r.result.createObjectStore("windows", {keyPath: "close"}); r.onsuccess = () => { HDB.db = r.result; loadHist(); }; } catch (e) {} })();
function histSave(row) { try { if (HDB.db) HDB.db.transaction("windows", "readwrite").objectStore("windows").put(row); WH2.rows = WH2.rows.filter((x) => x.close !== row.close); WH2.rows.push(row); histRecompute(); histStatus(); if (window.__lpNativeWindowsChanged) window.__lpNativeWindowsChanged(); } catch (e) {} }
// saved windows feed the model: blended volatility plus a small prior from past outcomes
const WH2 = {rows: [], by: new Map(), n: 0, sig: null, pUp: 0.5, pAfterUp: null, pAfterDn: null};
function loadHist() { try { const rq = HDB.db.transaction("windows").objectStore("windows").getAll(); rq.onsuccess = () => { WH2.rows = rq.result || []; histRecompute(); histStatus(); }; } catch (e) {} }
function histRecompute() {
  const rs = WH2.rows.filter((x) => x.strike > 0 && x.end > 0 && x.strikeSrc !== "live").sort((a, b) => a.close - b.close).slice(-2000);
  WH2.n = rs.length; WH2.by = new Map(rs.map((x) => [x.close, x])); WH2.sig = null; WH2.pAfterUp = WH2.pAfterDn = null; WH2.pUp = 0.5;
  if (rs.length < 20) return;
  const r = rs.map((x) => Math.log(x.end / x.strike)), med = r.map(Math.abs).sort((a, b) => a - b)[Math.floor(r.length / 2)];
  const cap = Math.max(med * 1.4826 * 4, 1e-5), rc = r.map((v) => clamp(v, -cap, cap));
  WH2.sig = Math.sqrt(avg(rc.map((v) => v * v))) / Math.sqrt(WINDOW);
  WH2.pUp = (rs.filter((x) => x.up === 1).length + 5) / (rs.length + 10);
  const a = [0, 0], d = [0, 0];
  for (let i = 1; i < rs.length; i++) if (rs[i].close - rs[i - 1].close === WINDOW) { const t = rs[i - 1].up === 1 ? a : d; t[0] += rs[i].up === 1 ? 1 : 0; t[1]++; }
  if (a[1] >= 15) WH2.pAfterUp = (a[0] + 5) / (a[1] + 10);
  if (d[1] >= 15) WH2.pAfterDn = (d[0] + 5) / (d[1] + 10);
  // Hour-of-day UP rate (local time) + path-shape stats from saved minute paths.
  WH2.byHour = {};
  for (const x of rs) { const h = new Date(x.close * 1000).getHours(); const b = WH2.byHour[h] || (WH2.byHour[h] = [0, 0]); b[0] += x.up === 1 ? 1 : 0; b[1]++; }
  let cross = 0, crossN = 0, exc = [], rev = 0, revN = 0;
  for (const x of rs) {
    let p = x.path; if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = null; } }
    if (!Array.isArray(p)) continue;
    const v = p.filter(q => q != null && isFinite(q) && q > 0);
    if (v.length < 12 || !(x.strike > 0)) continue;
    let c = 0; for (let i = 1; i < v.length; i++) if ((v[i-1] - x.strike) * (v[i] - x.strike) < 0) c++;
    cross += c; crossN++;
    exc.push(Math.max(...v.map(q => Math.abs(q / x.strike - 1))));
    const mid = v[7]; if (mid && x.end) { revN++; if ((mid - x.strike) * (x.end - x.strike) < 0) rev++; }
  }
  exc.sort((x, y) => x - y);
  WH2.pathStats = crossN >= 20 ? {n: crossN, crossPerWindow: cross / crossN, medExcursion: exc[Math.floor(exc.length/2)] || 0, reversalRate: revN ? rev / revN : null} : null;
}
const PRESETS = {
  conservative: {autoMode: "hold", autoMax: 2, autoDip: 3, autoCooldown: 60, autoMinLeft: 90, autoSL: 8, autoTrail: 6, autoRev: 0, autoGuard: true, autoGuardZ: 0.4, autoStopWait: true, autoMinPw: 60},
  balanced: {autoMode: "signal", autoMax: 6, autoDip: 0, autoCooldown: 12, autoMinLeft: 45, autoSL: 0, autoTrail: 0, autoRev: 0, autoTP: 0, autoGuard: true, autoGuardZ: 0.5, autoStopWait: true, autoMinPw: 0, autoStakePct: 0},
  aggressive: {autoMode: "scalp", autoMax: 8, autoDip: 0, autoCooldown: 10, autoMinLeft: 20, autoSL: 0, autoTrail: 0, autoRev: 0, autoGuard: false, autoStopWait: false, autoMinPw: 0},
  "ultra-conservative": {autoMode: "hold", autoMax: 1, autoDip: 2, autoCooldown: 120, autoMinLeft: 150, autoSL: 5, autoTrail: 4, autoRev: 0, autoGuard: true, autoGuardZ: 0.5, autoStopWait: true, autoMinPw: 70, maxOpenPos: 1, dailyLossOn: true, dailyLossLimit: 10},
  "quick-scalp": {autoMode: "scalp", autoMax: 6, autoDip: 0, autoCooldown: 5, autoMinLeft: 30, autoSL: 4, autoTrail: 3, autoRev: 0, autoGuard: true, autoGuardZ: 0.3, autoStopWait: true, autoMinPw: 50, maxOpenPos: 4, dailyLossOn: true, dailyLossLimit: 30}};
function memStatus() {
  const e = $("#s_mstat"); if (!e) return; const c = calib();
  e.textContent = "Windows " + WH2.n + " · calibration " + c.n + " auto bets (x" + c.k.toFixed(2) + ") · patterns " + Object.keys(PB.stats).length + " · whale " + (WH.stats.buy.w + WH.stats.buy.l + WH.stats.sell.w + WH.stats.sell.l) + " calls. Your bets and balance are never touched.";
}
function memReset(w) {
  const names = {win: "saved windows", cal: "calibration", pat: "pattern and whale stats", all: "ALL learned memory"};
  if (!confirm("Reset " + names[w] + "? Export your window history first if you want a backup. Bets and balance are kept.")) return;
  if (w === "win" || w === "all") { try { HDB.db.transaction("windows", "readwrite").objectStore("windows").clear(); } catch (e) {} WH2.rows = []; histRecompute(); }
  if (w === "cal" || w === "all") { ST.memFrom = nowS(); saveST(); }
  if (w === "pat" || w === "all") { PB.stats = {}; PB.pend = []; PB.seen = {}; savePB(); WH.stats = {buy: {w: 0, l: 0}, sell: {w: 0, l: 0}}; WH.pend = []; WH.seen = 0; saveWH(); }
  histStatus(); memStatus(); if ((w === "win" || w === "all") && window.__lpNativeWindowsCleared) window.__lpNativeWindowsCleared(); toast("Memory reset: " + names[w]);
}
// ---------- saved-window bootstrap forecast (synthetic OHLC candles) ----------
// A forecast candle counts as "wrong" when its close lands this far (%) from the actual
// minute close. Used for per-candle learning and the "N wrong" badge on graded forecasts.
const WRONG_CANDLE_PCT = 0.05;
// Tolerance grows with the horizon (later minutes can legitimately wander further) and
// widens in fast tape so a volatile window does not flag every candle as wrong.
function wrongCandleTolerance(i) {
  // Keep tolerance honest: base threshold with only mild horizon widening.
  // Old version multiplied by current volatility (up to 2.5x) and horizon (up to ~1.93x),
  // so a 0.05% setting could silently become ~0.24% and mark bad candles OK.
  const base = clamp(+ST.wcThreshold || WRONG_CANDLE_PCT, 0.01, 0.5);
  return base * (1 + clamp(+i || 0, 0, 14) / 60); // M1=1.00x ... M15=1.23x max
}
// Count candles whose signed error (forecast - actual, %) exceeded their tolerance.
function wrongCandleCount(errs) {
  if (!Array.isArray(errs)) return 0;
  let c = 0;
  for (let i = 0; i < errs.length && i < 15; i++) if (Number.isFinite(errs[i]) && Math.abs(errs[i]) >= wrongCandleTolerance(i)) c++;
  return c;
}
const PRED_KEY = "btc15_window_prediction_v1", PRED_SCORE_KEY = "btc15_window_prediction_scores_v1";
let PRED = null, PRED_SCORES = [];
try { PRED = JSON.parse(localStorage.getItem(PRED_KEY) || "null"); if (!PRED || !Number.isFinite(+PRED.for) || !Array.isArray(PRED.candles) || PRED.candles.length !== 15 || PRED.candles.some(c => !c || ![c.t,c.o,c.c,c.h,c.l].every(Number.isFinite))) PRED = null; } catch (e) { PRED = null; }
try { PRED_SCORES = JSON.parse(localStorage.getItem(PRED_SCORE_KEY) || "[]"); if (!Array.isArray(PRED_SCORES)) PRED_SCORES = []; } catch (e) { PRED_SCORES = []; }
const PH_KEY = "btc15_forecast_hist_v1"; let PRED_HIST = [];
try { PRED_HIST = JSON.parse(localStorage.getItem(PH_KEY) || "[]"); if (!Array.isArray(PRED_HIST)) PRED_HIST = []; PRED_HIST = PRED_HIST.filter(f => f && Number.isFinite(+f.for) && Array.isArray(f.candles) && f.candles.length >= 1 && f.candles.length <= 15 && f.candles.every(c => c && [c.t,c.o,c.c,c.h,c.l].every(Number.isFinite))); } catch (e) { PRED_HIST = []; }
function dedupeForecasts(list) {
  const by = new Map();
  for (const f of list || []) if (f && Number.isFinite(+f.for)) {
    const prev = by.get(f.for);
    // Never let a refreshed ungraded duplicate erase a graded result / wrong candles.
    if (prev && prev.res && !f.res) f.res = prev.res;
    by.set(f.for, f);
  }
  return [...by.values()].sort((a, b) => a.for - b.for);
}
// Saved predicted-end line: [time, price] points from anchor through each forecast
// candle close, ending at the predicted end. Persisted with the forecast so the line
// stays on the graph after the window closes and can be graded/taught from.
function forecastLine(f) {
  if (!f || !Array.isArray(f.candles) || !f.candles.length) return [];
  const startIdx = f.partial ? clamp(Math.floor(((f.candles[0] && f.candles[0].t) || f.for) - f.for) / 60, 0, 14) : 0;
  const pts = [[f.for + startIdx * 60, f.anchor != null ? f.anchor : f.candles[0].o]];
  for (const c of f.candles) pts.push([c.t + 60, c.c]);
  return pts.filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0)
    .map(p => [p[0], Math.round(p[1] * 100) / 100]);
}
function ensureForecastLine(f) {
  if (!f) return f;
  if (!Array.isArray(f.line) || f.line.length < 2) f.line = forecastLine(f);
  if (f.line.length) { f.predEnd = f.line[f.line.length - 1][1]; f.predEndT = f.line[f.line.length - 1][0]; }
  return f;
}
// End-move scale learned from graded lines: if predicted end moves have run
// systematically hot/cold vs actual, scale the next curve's move toward reality.
// Regression slope through origin, sample-weighted, hard-capped.
function endScaleFromPairs(pairs) {
  const xs = (pairs || []).filter(p => p && Number.isFinite(p.pred) && Number.isFinite(p.act) && Math.abs(p.pred) > 0.00005);
  if (xs.length < 10) return 1;
  let num = 0, den = 0;
  for (const p of xs) { num += p.pred * p.act; den += p.pred * p.pred; }
  if (!(den > 0)) return 1;
  const slope = clamp(num / den, 0.5, 1.3), w = xs.length / (xs.length + 20);
  return clamp(1 + (slope - 1) * w, 0.7, 1.15);
}
PRED_HIST = dedupeForecasts(PRED_HIST).map(ensureForecastLine);
if (PRED) ensureForecastLine(PRED);
if (PRED && !PRED_HIST.some((f) => f.for === PRED.for)) PRED_HIST = dedupeForecasts(PRED_HIST.concat([PRED]));
const WC_KEY = "btc15_wrong_candles_v1";
function saveWrongCandleLedger() {
  try {
    const rows = PRED_HIST.filter(f => f.res && Array.isArray(f.res.candleErrs))
      .slice(-128).map(f => ({for:f.for, gradedAt:f.res.gradedAt||null, partial:!!f.partial,
        errs:f.res.candleErrs.map(e => Number.isFinite(e) ? Math.round(e*10000)/10000 : null),
        wrong:wrongCandleCount(f.res.candleErrs)}));
    localStorage.setItem(WC_KEY, JSON.stringify(rows));
  } catch(e) {}
}
function restoreWrongCandles() {
  try {
    const rows = JSON.parse(localStorage.getItem(WC_KEY) || "[]");
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      const f = PRED_HIST.find(x => x.for === r.for);
      if (f && Array.isArray(r.errs)) {
        f.res = f.res || {gradedAt:r.gradedAt, partial:!!r.partial};
        if (!Array.isArray(f.res.candleErrs) || !f.res.candleErrs.some(Number.isFinite)) f.res.candleErrs = r.errs;
      }
    }
  } catch(e) {}
}
const savePH = () => {
  PRED_HIST = dedupeForecasts(PRED_HIST).slice(-128);
  saveWrongCandleLedger();
  const compact = PRED_HIST.map(f => { ensureForecastLine(f); const g = Object.assign({}, f); delete g.cal; return Object.assign(g, {
    anchor: Math.round(f.anchor*100)/100,
    candles: f.candles.map(c => ({t:c.t,o:Math.round(c.o*100)/100,c:Math.round(c.c*100)/100,h:Math.round(c.h*100)/100,l:Math.round(c.l*100)/100}))
  }); });
  try { localStorage.setItem(PH_KEY, JSON.stringify(compact)); }
  catch(e) {
    // Quota: keep newest 64 instead of silently leaving stale storage behind.
    try { PRED_HIST = PRED_HIST.slice(-64); localStorage.setItem(PH_KEY, JSON.stringify(compact.slice(-64))); saveWrongCandleLedger(); }
    catch(e2) { try { logErr("savePH quota", e2); } catch(_) {} }
  }
};
restoreWrongCandles();
// Combined forecast trust: direction alone flattered the forecast (65% direction read as
// 99% trust while path MAE was 0.38% and ~92% of graded candles were wrong). Trust now
// blends direction, path error, and wrong-candle rate, so a forecast must be accurate
// in level, not just side, to earn a high score.
function forecastTrust(hit, mae, wrongRate) {
  const dir = clamp(((hit == null ? 0.5 : hit) - 0.35) / 0.3, 0.05, 1);
  const path = clamp(1 - (mae == null ? 0.003 : mae) / 0.006, 0.05, 1);
  const candle = clamp(1 - (wrongRate == null ? 0.5 : wrongRate), 0.05, 1);
  return {trust: clamp(0.45 * dir + 0.35 * path + 0.2 * candle, 0.05, 1), parts: {dir, path, candle}};
}
// Forecast candle half-wick (log terms): sized from neighbor minute-step dispersion and
// live volatility, not a token fraction of the mean step, so candles cover a realistic
// minute range. The mean path itself is not inflated — only the uncertainty band widens.
function forecastWickSpread(raw, liveVol, stepSD, scale) {
  const lv = Math.max(liveVol || 0, 0.00002);
  const sd = Math.max(stepSD || 0, 0) * clamp(scale || 1, 0.55, 1.8);
  const base = Math.hypot(0.75 * sd, 0.6 * lv, 0.35 * Math.abs(raw || 0));
  const cap = Math.max(lv * 0.5, Math.min(0.006, lv * 2.5));
  return clamp(base, lv * 0.5, cap);
}
function forecastCalibration() {
  const graded = PRED_HIST.filter((f) => f.res && !f.partial && Number.isFinite(f.res.end)).slice(-30);
  const n = graded.length;
  // Per-candle average signed error (forecast - actual, in %) at each minute of the window.
  // Only candles present in at least 3 graded forecasts count, so the correction is earned, not guessed.
  const perCandle = [];
  for (let i = 0; i < 15; i++) {
    let wsum = 0, wtot = 0;
    for (let fi = 0; fi < graded.length; fi++) {
      const f = graded[fi];
      const e = f.res && f.res.candleErrs ? f.res.candleErrs[i] : null;
      // Recent forecasts count more: recency weight decays back through the graded list.
      const recency = Math.exp(-(graded.length - 1 - fi) / 8);
      if (Number.isFinite(e)) { wsum += e * recency; wtot += recency; }
    }
    perCandle[i] = wtot >= 3 ? wsum / wtot : null;
  }
  if (!n) return {n: 0, hit: null, mae: null, bias: 0, shrink: 1, trust: 0.7, trustParts: null, wrongRate: null, gradedCandles: 0, correction: 0, totalWrong: 0, perCandle: [], endMae: null, endScale: 1, lastPredEnd: null, lastActualEnd: null, lastEndErr: null};
  const totalWrong = graded.reduce((s, f) => s + wrongCandleCount(f.res && f.res.candleErrs ? f.res.candleErrs : []), 0);
  const gradedCandles = graded.reduce((s, f) => s + (f.res && Array.isArray(f.res.candleErrs) ? f.res.candleErrs.slice(0, 15).filter(Number.isFinite).length : 0), 0);
  const wrongRate = gradedCandles ? totalWrong / gradedCandles : null;
  // Recency-weighted direction accuracy and path error: recent windows drive the calibration.
  const half = clamp(+ST.learnHalf || 8, 1, 50);
  let wHit = 0, wMae = 0, wTot = 0;
  graded.forEach((f, fi) => {
    const recency = Math.exp(-(graded.length - 1 - fi) / half);
    wHit += f.res.dir * recency; wMae += (f.res.mae || 0) * recency; wTot += recency;
  });
  const hit = wHit / wTot;
  const mae = wMae / wTot;
  const bias = clamp(graded.reduce((s, f) => s + f.res.end, 0) / n, -0.0015, 0.0015);
  // Learn from preserved forecasts: correct repeated end bias, and shrink the path
  // when direction calls have been weak. Weight grows with graded sample size.
  const weight = n / (n + 8);
  const hitShrink = clamp(0.85 + 0.6 * (hit - 0.5), 0.7, 1.0);
  const maeShrink = clamp(1 - mae * 70, 0.55, 1.0);
  const shrink = n >= 5 ? clamp(1 - weight * (1 - hitShrink * maeShrink), 0.45, 1.0) : 1;
  // Candle-level learning: at minute i the forecast has, on average, been off by
  // perCandle[i] percent (signed). Target cumulative log-shift that cancels it, weighted
  // by sample size and capped so a single outlier window cannot whip the curve around.
  const learnOn = ST.learnCandles !== false;
  const perCandleFix = perCandle.map((e) => (e == null || !learnOn) ? null : clamp(-e / 100 * weight, -0.0025, 0.0025));
  const trustInfo = forecastTrust(hit, mae, wrongRate);
  const trust = n < 10 ? 0.7 : trustInfo.trust;
  // Gate on the combined trust, not direction alone: a high-MAE / mostly-wrong-candle
  // forecast gets shrunk toward the model even when its direction hit rate looks fine.
  // (The ensemble blend in buildWindowPrediction also keys off this combined trust.)
  const gatedShrink = ST.fcTrustGate !== false && trust * 100 < (+ST.fcTrustMin || 50) ? shrink * Math.max(0.15, trust) : shrink;
  const endMae = graded.reduce((s, f) => s + Math.abs(f.res.end), 0) / n;
  const endScale = endScaleFromPairs(graded.map(f => {
    const pe = f.res.predEnd != null ? f.res.predEnd : (f.predEnd != null ? f.predEnd : null);
    const ae = f.res.actualEnd != null ? f.res.actualEnd : null;
    return (pe != null && ae != null && f.anchor > 0) ? {pred: (pe - f.anchor) / f.anchor, act: (ae - f.anchor) / f.anchor} : null;
  }));
  const lastG = graded[graded.length - 1];
  return {n, hit, mae, bias, shrink: gatedShrink, trust, trustParts: trustInfo.parts, wrongRate, gradedCandles, correction: -bias * weight, totalWrong, perCandle: perCandleFix,
    endMae, endScale,
    lastPredEnd: lastG.res.predEnd != null ? lastG.res.predEnd : (lastG.predEnd != null ? lastG.predEnd : null),
    lastActualEnd: lastG.res.actualEnd != null ? lastG.res.actualEnd : null,
    lastEndErr: lastG.res.end};
}
// Parse optional AI path: array of 15 cumulative % moves from anchor to each minute close.
// Accepts path, pathPct, or returns. Returns null if unusable.
function parseAiPath(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const raw = parsed.path || parsed.pathPct || parsed.returns;
  if (!Array.isArray(raw) || raw.length < 10) return null;
  const nums = raw.slice(0, 15).map((v) => {
    const n = typeof v === "number" ? v : parseFloat(v);
    return Number.isFinite(n) ? n : null;
  });
  if (nums.filter((v) => v != null).length < 10) return null;
  // Fill gaps by linear carry; clamp extreme values to keep blend stable (±3%).
  for (let i = 0; i < 15; i++) {
    if (nums[i] == null) nums[i] = i ? nums[i - 1] : 0;
    nums[i] = clamp(nums[i], -3, 3);
  }
  while (nums.length < 15) nums.push(nums[nums.length - 1] || 0);
  return nums;
}

// Convert AI cumulative % path into a 16-point cumulative log-return curve (index 0 = 0).
function aiPathToLogCurve(pathPct) {
  const curve = [0];
  for (let i = 0; i < 15; i++) {
    const pct = pathPct[i] != null ? pathPct[i] : (pathPct[i - 1] || 0);
    curve.push(Math.log(1 + pct / 100));
  }
  return curve;
}


// ---------- AI memory: every AI call stored, graded, fed back ----------
// Each Ask AI used to be memoryless and blended at 18-60%, so the forecast
// jumped drastically per call. Now calls are persisted (bounded, no keys),
// graded when their window closes, summarized into the next prompt, and the
// blend is capped/smoothed/shrunk by recent graded AI accuracy.
const AI_MEM_KEY = "btc15_ai_memory_v1";
let AI_MEM = [];
try {
  const rawMem = JSON.parse(localStorage.getItem(AI_MEM_KEY) || "[]");
  if (Array.isArray(rawMem)) AI_MEM = rawMem.filter(x => x && isFinite(+x.at)).slice(-200);
} catch (e) { AI_MEM = []; }
function aiMemSave() {
  AI_MEM = AI_MEM.slice(-200);
  try { localStorage.setItem(AI_MEM_KEY, JSON.stringify(AI_MEM)); } catch (e) {}
  // Android: piggyback the on-device windows file autosave trigger so AI
  // memory rides along in WebView storage flushes; the file itself is windows.
  try { if (window.__lpNativeWindowsChanged) window.__lpNativeWindowsChanged(); } catch (e) {}
}
function aiMemStats() {
  const graded = AI_MEM.filter(x => x.graded && x.right != null);
  const recent = graded.slice(-10);
  const right = recent.filter(x => x.right).length;
  const endErrs = graded.filter(x => isFinite(+x.endErrPct)).map(x => Math.abs(+x.endErrPct));
  return {
    total: AI_MEM.length, graded: graded.length,
    recentN: recent.length, recentRight: right,
    recentAcc: recent.length ? right / recent.length : null,
    endMaePct: endErrs.length ? endErrs.reduce((a, b) => a + b, 0) / endErrs.length : null
  };
}
// Grade stored calls whose target window has closed, using saved windows.
function aiMemGrade() {
  let changed = false;
  const now = nowS();
  for (const x of AI_MEM) {
    if (x.graded || !(x.windowClose <= now)) continue;
    const row = (WH2.rows || []).find(w => +w.close === +x.windowClose && +w.end > 0 && +w.strike > 0);
    if (!row) continue;
    const actual = +row.end >= +row.strike ? "UP" : "DOWN";
    x.graded = true; x.actualCall = actual; x.actualEnd = +row.end;
    x.right = x.call === "WAIT" ? null : (x.call === actual);
    x.endErrPct = x.predEnd != null && +row.end > 0 ? +(((x.predEnd - row.end) / row.end) * 100).toFixed(4) : null;
    changed = true;
  }
  if (changed) aiMemSave();
  return changed;
}
// EMA-smooth a new AI path with the previous same-window AI path (50/50) so
// successive calls nudge the forecast instead of whipsawing it.
function aiSmoothPath(path, prevPath) {
  if (!Array.isArray(path)) return path;
  if (!Array.isArray(prevPath) || prevPath.length < 15) return path.slice();
  return path.map((v, i) => +(((v + (prevPath[i] != null ? prevPath[i] : v)) / 2)).toFixed(4));
}
// Blend weight: capped ~25% (was up to 60%), scaled by recent graded AI
// accuracy, shrunk when AI disagrees with the model without a track record.
function aiBlendWeight(conf01, modelEndLog, aiCall) {
  let w = clamp(0.08 + clamp(conf01, 0, 1) * 0.17, 0.08, 0.25);
  const st = aiMemStats();
  if (st.recentN >= 5 && st.recentAcc != null) {
    if (st.recentAcc < 0.45) w *= 0.5;
    else if (st.recentAcc >= 0.65) w *= 1.2;
  }
  const modelUp = (modelEndLog || 0) >= 0;
  const disagree = (aiCall === "UP" && !modelUp) || (aiCall === "DOWN" && modelUp);
  if (disagree && (st.recentN < 5 || (st.recentAcc != null && st.recentAcc < 0.5))) w *= 0.6;
  return {weight: clamp(w, 0.03, 0.25), recentAcc: st.recentAcc, recentN: st.recentN, disagree};
}
// Compact memory for the next prompt: last 3 calls this window + graded record.
function aiMemPromptMemory() {
  aiMemGrade();
  const r2 = (v) => v == null || !isFinite(+v) ? null : Math.round(+v * 100) / 100;
  const thisWindow = AI_MEM.filter(x => +x.windowClose === +S.close || +x.windowStart === +S.close).slice(-3).map(x => ({
    at: new Date(x.at * 1000).toISOString().slice(11, 19),
    price: r2(x.price), call: x.call, confidence: x.confidence,
    predEnd: r2(x.predEnd), reason: String(x.reason || "").slice(0, 80)
  }));
  const graded = AI_MEM.filter(x => x.graded && x.right != null);
  const recent = graded.slice(-10);
  const misses = graded.filter(x => !x.right).slice(-3).map(x =>
    "called " + x.call + " at $" + Math.round(x.price).toLocaleString() +
    ", closed " + x.actualCall + " at $" + Math.round(x.actualEnd).toLocaleString());
  const st = aiMemStats();
  return {
    yourPreviousCallsThisWindow: thisWindow,
    yourRecord: recent.length
      ? "your last " + recent.length + " graded calls: " + st.recentRight + " right" +
        (misses.length ? "; recent misses: " + misses.join("; ") : "")
      : "no graded calls yet",
    instruction: thisWindow.length
      ? "The previous calls above are YOUR earlier view this window. Only change direction or path materially if price action since then justifies it, and say what changed in the reason."
      : "No previous call this window."
  };
}
// Record one AI call (no keys, ever) and return the stored entry.
function aiMemRecord(call, confidence, reason, path, smoothedPath) {
  let modelP = null;
  try { const mm = model(nowS()); if (mm && isFinite(+mm.p)) modelP = +(+mm.p).toFixed(3); } catch (e) {}
  const predEnd = path && path.length >= 15 && S.price > 0 ? +(S.price * (1 + path[14] / 100)).toFixed(2) : null;
  const entry = {
    at: Math.round(nowS()), windowStart: S.open, windowClose: S.close,
    price: S.price != null ? +(+S.price).toFixed(2) : null,
    strike: S.strike != null ? +(+S.strike).toFixed(2) : null,
    minutesLeft: S.close != null ? Math.max(0, Math.round((S.close - nowS()) / 60)) : null,
    call, confidence, reason: String(reason || "").slice(0, 180),
    path: path || null, smoothedPath: smoothedPath || path || null, predEnd,
    modelProbUp: modelP,
    modelForecastEnd: PRED && PRED.candles && PRED.candles[14] ? +PRED.candles[14].c.toFixed(2) : null,
    provider: (() => { try { return new URL(PROF.aiEndpoint).hostname; } catch (e) { return ""; } })(),
    model: PROF.aiModel || "",
    graded: false, right: null, actualCall: null, actualEnd: null, endErrPct: null
  };
  AI_MEM.push(entry);
  aiMemSave();
  return entry;
}
window.__lpAiMemory = () => ({count: AI_MEM.length, stats: aiMemStats(), calls: AI_MEM.slice()});
window.__lpAiMemoryImport = (calls) => {
  if (!Array.isArray(calls)) return 0;
  const seen = new Set(AI_MEM.map(x => x.at + "|" + x.windowStart + "|" + x.call));
  let added = 0;
  for (const x of calls) {
    if (!x || !isFinite(+x.at)) continue;
    const k = x.at + "|" + x.windowStart + "|" + x.call;
    if (seen.has(k)) continue;
    const clean = {...x}; delete clean.apiKey; delete clean.aiApiKey; delete clean.key;
    AI_MEM.push(clean); seen.add(k); added++;
  }
  AI_MEM.sort((a, b) => a.at - b.at);
  aiMemSave();
  return added;
};

function buildWindowPrediction(start, anchor) {
  const normPath = (w) => { let path = w.path; if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { return null; } } return Array.isArray(path) ? path : null; };
  const rows = WH2.rows.map(w => Object.assign({}, w, {path: normPath(w)})).filter(w => w.path && w.path.length >= 12 && w.path.filter(v => v != null && isFinite(v) && v > 0).length >= 12).slice(-2000);
  if (rows.length < 8 || !(anchor > 0)) return null;
  const usable = rows.map(w => {
    const path = w.path.slice(0,16), base = path.find(v => v != null && v > 0);
    if (!base || path.filter(v => v != null).length < 12) return null;
    const ret = path.map(v => v == null ? null : Math.log(v / base));
    // Fill isolated missing minutes by carrying the most recent known return forward.
    for (let i=0;i<ret.length;i++) if (ret[i] == null) ret[i] = i ? ret[i-1] : 0;
    return {w, ret};
  }).filter(Boolean);
  if (!usable.length) return null;
  // Segment alignment: match neighbors on the segment that actually precedes this
  // forecast. A live-remainder forecast starting mid-window compares the recent past
  // ending at that minute offset; a next-window forecast must not match historical
  // openings against the current window's opening (momentum/vol/strike terms cover it);
  // only a forecast at the window open compares opening segments.
  const startOff = S.open != null ? Math.round((start - S.open) / 60) : 0;
  const segEnd = startOff > 0 && startOff < 15 ? startOff : (startOff <= 0 ? 5 : 0);
  const segStart = startOff > 0 && startOff < 15 ? Math.max(0, startOff - 5) : 0;
  const livePath = segEnd > 0 && S.open != null ? pathOf(S.open) : null;
  const liveRet = livePath ? livePath.map(v => v == null ? null : Math.log(v / (livePath.find(x => x != null) || anchor))) : null;
  const liveVol0 = Math.max(SIG()*Math.sqrt(60), 0.00002);
  const recent = (mins) => { const cs = S.candles.filter(c => c[0] + 60 <= nowS()).slice(-mins); return cs.length >= 2 ? Math.log(cs[cs.length-1][2] / cs[0][1]) : 0; };
  const mom5 = recent(5), mom15 = recent(15);
  const scored = usable.map(x => {
    let err = 0, n = 0;
    if (liveRet && liveRet[segStart] != null) for (let i = segStart + 1; i <= Math.min(segEnd, liveRet.length - 1, x.ret.length - 1); i++)
      if (liveRet[i] != null && x.ret[i] != null && x.ret[segStart] != null) { err += ((liveRet[i] - liveRet[segStart]) - (x.ret[i] - x.ret[segStart])) ** 2; n++; }
    const pathErr = n ? err/n : 0.000001;
    const histVol = Math.sqrt(x.ret.slice(1).reduce((a,v,i)=>a+(v-x.ret[i])**2,0)/15);
    const volErr = (Math.log(Math.max(histVol,0.00002)/liveVol0) * 0.0004) ** 2;
    const momErr = ((x.ret[5]-mom5)*0.35)**2 + ((x.ret[15]-mom15)*0.2)**2;
    const ageDays = Math.max(0,(nowS()-x.w.close)/86400);
    const sigmaErr = Number.isFinite(x.w.sigma) && x.w.sigma > 0 ? (Math.log(x.w.sigma/Math.max(liveVol0,1e-6))*0.0003)**2 : 0;
    const strikeDist = x.w.strike > 0 && x.w.path && x.w.path.find(v=>v!=null) ? Math.log(x.w.path.find(v=>v!=null)/x.w.strike) : 0;
    const liveStrikeDist = S.strike > 0 ? Math.log(anchor/S.strike) : 0;
    const strikeErr = ((strikeDist-liveStrikeDist)*0.25)**2;
    const qualityErr = (x.w.strikeSrc === "live" ? 2e-7 : 0) + (x.w.src === "worker" ? 5e-8 : 0);
    return {ret:x.ret, score:pathErr + volErr + momErr + sigmaErr + strikeErr + qualityErr + ageDays*1e-9, close:x.w.close};
  }).sort((a,b) => a.score-b.score || b.close-a.close).slice(0, Math.min(32, usable.length));
  const medScore = scored.length ? scored[Math.floor(scored.length/2)].score : 0.000001;
  let weights = scored.map(x => Math.exp(-x.score / Math.max(medScore, 1e-9)));
  const wTotal = weights.reduce((a,b)=>a+b,0) || 1;
  weights = weights.map(w => Math.min(w, wTotal * 0.25));
  const sw = weights.reduce((a,b)=>a+b,0), curve = [];
  for (let i=0;i<16;i++) {
    let v=0, wt=0;
    scored.forEach((x,j)=>{ if (x.ret[i] != null) { v += x.ret[i]*weights[j]; wt += weights[j]; } });
    curve.push(wt ? v/wt : (curve[i-1] || 0));
  }
  // Per-minute neighbor step dispersion around the mean curve — the honest width of
  // what similar windows actually did minute to minute. Drives forecast candle wicks.
  const stepSD = [];
  for (let i=0;i<15;i++) {
    let v=0, wt=0; const meanStep = curve[i+1] - curve[i];
    scored.forEach((x,j)=>{ if (x.ret[i] != null && x.ret[i+1] != null) { v += weights[j] * ((x.ret[i+1] - x.ret[i]) - meanStep) ** 2; wt += weights[j]; } });
    stepSD.push(wt ? Math.sqrt(v/wt) : 0);
  }

  // --- AI path / direction blend (optional) ---
  // When enabled and a recent AI result exists, blend the bootstrap cumulative log curve
  // with the AI path (preferred) or apply a mild directional tilt from the AI call.
  let aiBlendUsed = false, aiBlendMode = null, aiBlendW = 0;
  const aiFresh = AI && AI.last && AI.last.at && (nowS() - AI.last.at) < 20 * 60;
  const aiBlendOn = ST.aiBlendPath !== false && PROF.aiOn && aiFresh;
  if (aiBlendOn && AI.last) {
    const aiPath = Array.isArray(AI.last.path) ? AI.last.path : null;
    const conf01 = clamp((AI.last.confidence || 50) / 100, 0.05, 1);
    if (aiPath && aiPath.length >= 15) {
      const aiCurve = aiPathToLogCurve(aiPath);
      // Capped ~25% (was 18-60%: forecast jumped per call), scaled by recent
      // graded AI accuracy, shrunk on unsupported disagreement with model.
      aiBlendW = aiBlendWeight(conf01, curve[15], AI.last.call).weight;
      for (let i = 0; i < 16; i++) {
        const a = aiCurve[i] != null ? aiCurve[i] : curve[i];
        curve[i] = (1 - aiBlendW) * curve[i] + aiBlendW * a;
      }
      aiBlendUsed = true;
      aiBlendMode = "path";
    } else if (AI.last.call === "UP" || AI.last.call === "DOWN") {
      // Direction-only tilt: gently scale the path end toward the AI call.
      const end = curve[15] || 0;
      const wantUp = AI.last.call === "UP";
      const agree = (end >= 0) === wantUp;
      const tilt = Math.min(agree ? 0.08 * conf01 : 0.22 * conf01,
        aiBlendWeight(conf01, end, AI.last.call).weight);
      const targetEnd = wantUp ? Math.max(Math.abs(end), 0.00015) : -Math.max(Math.abs(end), 0.00015);
      const delta = (targetEnd - end) * tilt;
      if (Math.abs(end) > 1e-9) {
        const factor = 1 + delta / end;
        for (let i = 1; i < 16; i++) curve[i] *= factor;
      } else {
        for (let i = 1; i < 16; i++) curve[i] += delta * (i / 15);
      }
      aiBlendUsed = true;
      aiBlendMode = "direction";
      aiBlendW = tilt;
    }
  }

  // Scale historical shape to current realized volatility; never claim a point forecast is certain.
  const histVol = Math.sqrt(curve.slice(1).reduce((a,v,i)=>a+(v-curve[i])**2,0)/15);
  const liveVol = Math.max(SIG()*Math.sqrt(60), 0.00002);
  const scale = clamp(liveVol / Math.max(histVol, 0.00002), 0.55, 1.8);
  const cal = forecastCalibration();
  const dispersion0 = scored.reduce((a,x)=>a+x.score,0)/Math.max(scored.length,1);
  let confidence0 = clamp((usable.length/80)*Math.exp(-dispersion0*2e7),0.12,0.72);
  if (cal.n >= 5) confidence0 = clamp(confidence0 * clamp(0.7 + 0.6 * cal.hit, 0.7, 1.15), 0.08, 0.72);
  const confShrink = 0.45 + 0.55 * clamp(confidence0 / 0.72, 0, 1);
  if (ST.fcEnsemble !== false) { const w = 0.3 + 0.7 * (cal.trust == null ? 0.7 : cal.trust); for (let i=1;i<16;i++) curve[i] *= w; }
  // Learned end-move scale from graded predicted-end lines (capped, sample-aware).
  if (cal.endScale && cal.endScale !== 1) for (let i = 1; i < 16; i++) curve[i] *= 1 + (cal.endScale - 1) * (i / 15);
  // Remainder forecasts start mid-window: use the curve segment from the
  // current minute offset, NOT full-window steps from minute 0 (v56 bug:
  // remainder end landed -0.50% from live because opening-segment shape +
  // full per-candle corrections were replayed into the remaining minutes).
  const curveOff = (startOff > 0 && startOff < 15) ? startOff : 0;
  const segMove = curve[15] - curve[curveOff];
  const capMove = Math.max(SIG()*Math.sqrt(900)*2.5, 0.001);
  if (Math.abs(segMove) > capMove) { const f = capMove/Math.abs(segMove);
    for (let i=curveOff+1;i<16;i++) curve[i] = curve[curveOff] + (curve[i]-curve[curveOff]) * f; }
  const candles=[]; let prev=anchor, cumFix = (curveOff && cal.perCandle && Number.isFinite(cal.perCandle[curveOff-1])) ? cal.perCandle[curveOff-1] : 0, wickSum = 0;
  for(let i=0;i<15;i++) {
    const ci = Math.min(14, curveOff + i);
    const raw = (curve[ci+1]-curve[ci])*scale*cal.shrink*confShrink + cal.correction/15;
    // Per-candle learned cumulative log-shift (in %/100). Apply only the delta since the
    // previous candle so each minute is nudged toward where history actually landed.
    const target = cal.perCandle && Number.isFinite(cal.perCandle[ci]) ? cal.perCandle[ci] : cumFix;
    const fix = target - cumFix;
    cumFix = target;
    const close = prev * Math.exp(raw + fix);
    const spread = forecastWickSpread(raw, liveVol, stepSD[ci], scale); wickSum += spread;
    const high = Math.max(prev,close)*Math.exp(spread), low = Math.min(prev,close)*Math.exp(-spread);
    candles.push({t:start+i*60,o:prev,c:close,h:high,l:low}); prev=close;
  }
  let confidence = confidence0;
  // Slight confidence bump when AI path agreed with the bootstrap end direction.
  if (aiBlendUsed && AI.last && AI.last.call !== "WAIT") {
    const bootDirUp = (candles[14].c >= anchor);
    const aiUp = AI.last.call === "UP";
    if (bootDirUp === aiUp) confidence = clamp(confidence * (1 + 0.08 * clamp((AI.last.confidence || 50) / 100, 0, 1)), 0.08, 0.78);
  }
  let method = "historical-window bootstrap + preserved-forecast calibration";
  if (aiBlendUsed) {
    method = aiBlendMode === "path"
      ? ("historical-window bootstrap + AI path blend (" + Math.round(aiBlendW * 100) + "%)")
      : ("historical-window bootstrap + AI direction tilt (" + Math.round(aiBlendW * 100) + "%)");
  }
  return ensureForecastLine({for:start, created:nowS(), updated:nowS(), anchor, candles, sample:usable.length, neighbors:scored.length,
    confidence, cal, confShrink, wickSpread: candles.length ? wickSum / candles.length : 0, method, aiBlend: aiBlendUsed ? {mode: aiBlendMode, weight: aiBlendW, call: AI.last && AI.last.call, conf: AI.last && AI.last.confidence} : null});
}
function scoreWindowPrediction(actualStart) {
  const f = PRED_HIST.find(x => x.for === actualStart); if (!f || f.res) return false;
  const actual = pathOf(actualStart); if (!actual) return false;
  const startIdx = f.partial ? clamp(Math.floor(((f.candles[0] && f.candles[0].t) || actualStart) - actualStart) / 60, 0, 14) : 0;
  const forecast = [];
  forecast[startIdx] = f.anchor;
  f.candles.forEach((c, i) => { forecast[startIdx + i + 1] = c.c; });
  const pairs = [];
  for (let i = startIdx + 1; i < 16; i++) if (actual[i] != null && forecast[i] != null) pairs.push({a: actual[i], f: forecast[i]});
  if (pairs.length < (f.partial ? 3 : 10) || actual[15] == null || forecast[15] == null || actual[startIdx] == null) return false;
  const mae = pairs.reduce((s, x) => s + Math.abs(x.a - x.f) / x.a, 0) / pairs.length;
  const hit = (actual[15] >= actual[startIdx]) === (forecast[15] >= forecast[startIdx]) ? 1 : 0;
  const end = (forecast[15] - actual[15]) / actual[15];
  if (!f.partial && !PRED_SCORES.some((x) => x.t === actualStart)) {
    PRED_SCORES.push({t: actualStart, mae, dir: hit, end, n: pairs.length, predEnd: forecast[15], actualEnd: actual[15]});
    PRED_SCORES = PRED_SCORES.slice(-200); try { localStorage.setItem(PRED_SCORE_KEY, JSON.stringify(PRED_SCORES)); } catch (e) {}
  }
  // Track per-candle signed errors (forecast minus actual, in %). Index 0 = first candle
  // after the anchor, index 14 = candle 15. Signed so we can learn both magnitude and bias.
  const candleErrs = [];
  for (let i = startIdx + 1; i < 16; i++) {
    if (actual[i] != null && forecast[i] != null && actual[i] != 0) {
      const ci = i - 1; // preserve actual minute index for partial forecasts
      if (ci >= 0 && ci <= 14) candleErrs[ci] = (forecast[i] - actual[i]) / Math.abs(actual[i]) * 100;
    }
  }
  // Store per-candle error array in res if we have enough data
  ensureForecastLine(f);
  const res = {mae, dir: hit, end, partial: !!f.partial, gradedAt: nowS(), predEnd: forecast[15], actualEnd: actual[15], endErrUsd: forecast[15] - actual[15]};
  if (candleErrs.some(e => Number.isFinite(e))) res.candleErrs = candleErrs;
  f.res = res; savePH();
  return true;
}
function scorePastForecasts() {
  const now = nowS(); let changed = false;
  try { aiMemGrade(); } catch (e) {}
  for (const f of PRED_HIST.slice()) {
    if (f.for + 900 > now) continue;
    if (!f.res) changed = scoreWindowPrediction(f.for) || changed;
    else if (!Array.isArray(f.res.candleErrs) || !f.res.candleErrs.some(Number.isFinite)) {
      const keep = f.res; f.res = null;
      if (scoreWindowPrediction(f.for)) changed = true; else f.res = keep;
    }
  }
  return changed;
}
function ensureCurrentForecast() {
  if (S.open == null || S.close == null || S.price == null || WH2.rows.length < 8) return null;
  const existing = PRED_HIST.find((f) => f.for === S.open);
  if (existing) return existing;
  const left = S.close - nowS();
  if (left < 180) return null; // too late to make an honest remainder forecast
  const minuteStart = Math.floor(nowS() / 60) * 60;
  const full = buildWindowPrediction(minuteStart, S.price);
  if (!full) return null;
  const candles = full.candles.filter((c) => c.t >= minuteStart && c.t < S.close);
  if (candles.length < 3) return null;
  const partial = Object.assign({}, full, {for: S.open, created: nowS(), anchor: S.price, candles, partial: true,
    method: "live remainder forecast (made mid-window, preserved and graded separately)"});
  PRED_HIST = dedupeForecasts(PRED_HIST.concat([partial])); savePH();
  return partial;
}
let lastPathBackfill = 0;
// Minute path from 1-min candles, pathOf() convention: path[0] = open of the candle
// starting at window open; path[i] (i>=1) = close of candle starting open+(i-1)*60,
// so path[15] is the close of the final minute, not one minute after the window.
// getCandle(t) returns {o, c} or null.
function candlePath(getCandle, open) {
  const path = [];
  for (let i = 0; i < 16; i++) {
    const c = getCandle(i === 0 ? open : open + (i - 1) * 60);
    path.push(c ? (i === 0 ? c.o : c.c) : null);
  }
  return path;
}
// Paths written by the old backfill are shifted +1 minute: p[0]=open (correct),
// p[i]=close of candle i. Shifting back recovers q[2..15]=p[1..14] and drops the
// post-window point p[15]; only q[1] (close of minute 0) was never stored, so it is
// refilled from the candle cache when available, else left null (15/16 points remain).
function repairShiftedPath(path, firstClose) {
  const p = Array.isArray(path) ? path : [];
  const q = new Array(16).fill(null);
  q[0] = p[0] != null ? p[0] : null;
  q[1] = firstClose != null && isFinite(firstClose) ? firstClose : null;
  for (let i = 2; i < 16; i++) q[i] = p[i - 1] != null ? p[i - 1] : null;
  return q;
}
// Repair only identifiably-shifted rows (old pathSrc tags). pathSrc survives IndexedDB
// (histSave stores the whole row) and JSON export/import, but not CSV export or Worker
// sync (which writes explicit fields), so untagged rows cannot be told apart from
// correctly-recorded paths and are left alone.
function repairShiftedPaths(byTime) {
  let repaired = 0;
  for (const w of (WH2.rows || []).slice()) {
    if (w.pathSrc !== "coinbase-candles" && w.pathSrc !== "coinbase-candles-backfill") continue;
    let path = w.path;
    if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { path = null; } }
    if (!Array.isArray(path) || path.filter(v => v != null).length < 2) continue;
    const open = w.open || (w.close - 900);
    const first = byTime ? byTime.get(open) : null;
    w.path = repairShiftedPath(path, first ? first[2] : null);
    w.pathSrc = w.pathSrc + "-v2";
    try { if (HDB.db) HDB.db.transaction("windows", "readwrite").objectStore("windows").put(w); } catch(e) {}
    repaired++;
  }
  if (repaired) { histRecompute(); histStatus(); }
  return repaired;
}
function backfillWindowPaths() {
  const now = nowS(); if (now - lastPathBackfill < 300) return 0;
  if (!S.candles.length && !DBG.candleTry) return 0; // wait for first candle attempt so repair can refill q[1]
  lastPathBackfill = now;
  const byTime = new Map(S.candles.map(c => [c[0], c]));
  let filled = repairShiftedPaths(byTime);
  if (!S.candles.length) return filled;
  for (const w of WH2.rows) {
    if (Array.isArray(w.path) && w.path.filter(v => v != null).length >= 12) continue;
    const open = w.open || (w.close - 900);
    const path = candlePath((t) => { const c = byTime.get(t); return c ? {o: c[1], c: c[2]} : null; }, open);
    if (path.filter(v => v != null).length >= 12) { w.path = path; w.pathSrc = "coinbase-candles-v2"; histSave(w); filled++; }
  }
  return filled;
}

let oldBackfillBusy = false, lastOldBackfill = 0;
async function backfillOldWindowPaths() {
  // Pathless windows older than the candle cache: fetch that window's Coinbase
  // minute candles directly. Small batches, throttled, actual data only.
  const now = nowS();
  if (oldBackfillBusy || now - lastOldBackfill < 120) return 0;
  const missing = (WH2.rows || []).filter(w => {
    let path = w.path;
    if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { path = null; } }
    return !(Array.isArray(path) && path.filter(v => v != null).length >= 12) && w.close < now - 120;
  }).slice(-10);
  if (!missing.length) return 0;
  oldBackfillBusy = true; lastOldBackfill = now;
  let filled = 0;
  try {
    for (const w of missing) {
      const open = w.open || (w.close - 900);
      const start = new Date(open * 1000).toISOString(), end = new Date(w.close * 1000).toISOString();
      const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=" + encodeURIComponent(start) + "&end=" + encodeURIComponent(end));
      if (!r.ok) break;
      const rows = await r.json();
      if (!Array.isArray(rows) || !rows.length) continue;
      const byT = new Map(rows.map(c => [+c[0], c]));
      const path = candlePath((t) => { const c = byT.get(t); return c ? {o: +c[3], c: +c[4]} : null; }, open);
      if (path.filter(v => v != null && isFinite(v) && v > 0).length >= 12) {
        w.path = path; w.pathSrc = "coinbase-candles-backfill-v2"; histSave(w); filled++;
      }
    }
  } catch(e) { try { logErr("backfillOldWindowPaths", e); } catch(_) {} }
  oldBackfillBusy = false;
  if (filled) dirty = true;
  return filled;
}
let LIVE_REMAINDER = null, lastRemainderAt = 0;
function liveRemainderForecast() {
  const now = nowS();
  if (S.open == null || S.close == null || S.price == null || S.close - now < 60) return null;
  // Cache only while fresh AND anchored near live price; a stale preserved
  // forecast (or a fast move) forces immediate regeneration from live.
  if (LIVE_REMAINDER && LIVE_REMAINDER.for === S.open && now - lastRemainderAt < 30 &&
      Math.abs(S.price / LIVE_REMAINDER.anchor - 1) < 0.001) return LIVE_REMAINDER;
  const minuteStart = Math.floor(now / 60) * 60;
  const full = buildWindowPrediction(minuteStart, S.price);
  let candles = full ? full.candles.filter(c => c.t >= minuteStart && c.t < S.close) : [];
  if (candles.length < 1) {
    // Flat fallback anchored at live price (never a stale level): tiles and
    // chart still show a coherent remainder while history builds.
    candles = [];
    const sd = Math.max(SIG() * Math.sqrt(60), 0.00002);
    for (let t = minuteStart; t < S.close; t += 60)
      candles.push({t, o: S.price, c: S.price, h: S.price * Math.exp(sd), l: S.price * Math.exp(-sd)});
    if (!candles.length) return null;
  }
  candles = lpClampRemainder(candles, S.price, S.close - now, SIG());
  LIVE_REMAINDER = Object.assign({}, full || {}, {for:S.open, anchor:S.price, candles, partial:true, liveOnly:true,
    confidence: full ? full.confidence : 0.3, neighbors: full ? full.neighbors : 0,
    method:"live remainder forecast (not preserved, not graded)"});
  lastRemainderAt = now;
  return LIVE_REMAINDER;
}
function refreshWindowPrediction() {
  if (S.close == null || S.price == null) return;
  scorePastForecasts();
  backfillWindowPaths(); backfillOldWindowPaths();
  if (WH2.rows.length < 8) return;
  ensureCurrentForecast();
  liveRemainderForecast();
  const now = nowS(), lockAt = S.close - 30;
  const existingNext = PRED_HIST.find((f) => f.for === S.close && !f.partial);
  const current = (PRED && PRED.for === S.close) ? PRED : existingNext;
  if (current && (current.lockedAt || now >= lockAt)) {
    if (!current.lockedAt) { current.lockedAt = now; PRED_HIST = dedupeForecasts(PRED_HIST.filter(f => f.for !== current.for).concat([current])); savePH(); }
    PRED = current; try { localStorage.setItem(PRED_KEY, JSON.stringify(PRED)); } catch (e) {}
    return;
  }
  if (current && now - (current.updated || current.created || 0) < 60 &&
      Math.abs(S.price / (current.anchor || S.price) - 1) < 0.0035) { PRED = current; return; }
  const next = buildWindowPrediction(S.close, S.price);
  if (next) {
    PRED = next;
    try { localStorage.setItem(PRED_KEY, JSON.stringify(PRED)); } catch (e) {}
    PRED_HIST = dedupeForecasts(PRED_HIST.filter(f => f.for !== next.for).concat([next])); savePH();
  } else if (current) PRED = current;
}
function snapCalibration() {
  const rows = WH2.rows.filter(w => w.snap && Number.isFinite(w.snap.pm) && (w.up === 0 || w.up === 1 || w.up === true || w.up === false));
  if (!rows.length) return {n:0};
  const brier = rows.reduce((a,w)=>a+(w.snap.pm-(w.up?1:0))**2,0)/rows.length;
  const hit = rows.reduce((a,w)=>a+(((w.snap.pm>=0.5)==!!w.up)?1:0),0)/rows.length;
  return {n:rows.length,brier,hit};
}
function predictionStatusText() {
  const saved = WH2.rows.filter((w) => Array.isArray(w.path) && w.path.length >= 12).length;
  const cur = PRED_HIST.find((f) => f.for === S.open);
  const next = PRED && PRED.for === S.close ? PRED : PRED_HIST.find((f) => f.for === S.close && !f.partial);
  const cal = forecastCalibration();
  const parts = [];
  if (cur) {
    const end = cur.candles[cur.candles.length - 1];
    const drift = S.price && end ? (S.price - end.c) / end.c * 100 : null;
    parts.push((cur.partial ? "Current remainder forecast preserved" : "Current-window forecast preserved") +
      (end ? " · forecast end " + fmt$(end.c) : "") +
      (drift != null ? " · live price " + (drift >= 0 ? "+" : "") + drift.toFixed(3) + "% vs forecast end" : ""));
  } else if (saved < 8) parts.push("Forecast building · " + saved + "/8 saved windows with price paths");
  else parts.push("Current forecast will be preserved when the next window starts");
  if (next) parts.push("next-window forecast " + (next.lockedAt ? "locked" : "refreshing until lock") + " · " + next.neighbors + " similar windows · " + pctDisp(next.confidence) + "% confidence");
  const rem = LIVE_REMAINDER && LIVE_REMAINDER.for === S.open ? LIVE_REMAINDER : null;
  if (rem && rem.candles.length) parts.push("live remainder end " + fmt$(rem.candles[rem.candles.length-1].c) + " (not graded)");
  if (cal.n) parts.push("accuracy from " + cal.n + " graded preserved forecasts · direction " + Math.round(cal.hit * 100) + "% · path error " + (cal.mae * 100).toFixed(3) + "% · bias correction " + (cal.correction * 100 >= 0 ? "+" : "") + (cal.correction * 100).toFixed(3) + "%" + (cal.totalWrong ? " · " + cal.totalWrong + " wrong candles" : ""));
  else parts.push("awaiting first graded forecast");
  const snapCal = snapCalibration();
  if (snapCal.n) parts.push("saved model snapshots " + snapCal.n + " · direction " + Math.round(snapCal.hit*100) + "%");
  const usablePaths = WH2.rows.filter(w => { let path=w.path; if(typeof path==="string"){try{path=JSON.parse(path)}catch(e){path=null}} return Array.isArray(path)&&path.filter(v=>v!=null).length>=12; }).length;
  parts.push("saved windows used " + usablePaths + "/" + WH2.rows.length + " with paths");
  return parts.join(" · ");
}

function predictionStatusHTML() {
  const saved = WH2.rows.filter((w) => Array.isArray(w.path) && w.path.length >= 12).length;
  const cur = PRED_HIST.find((f) => f.for === S.open);
  const next = PRED && PRED.for === S.close ? PRED : PRED_HIST.find((f) => f.for === S.close && !f.partial);
  const cal = forecastCalibration(); const snapCal = snapCalibration();
  const rem = liveRemainderForecast();
  const usable = WH2.rows.filter(w => { let p=w.path; if(typeof p==="string"){try{p=JSON.parse(p)}catch(e){p=null}} return Array.isArray(p)&&p.filter(v=>v!=null).length>=12; }).length;
  const tile = (label, val, sub, cls) => '<div class="fc-tile '+(cls||"")+'"><div class="fc-lab">'+label+'</div><div class="fc-val">'+val+'</div>'+(sub?'<div class="fc-sub">'+sub+'</div>':"")+'</div>';
  const end = cur && cur.candles.length ? cur.candles[cur.candles.length-1] : null;
  const stale = lpForecastStale(cur, S.open, S.price);
  const remEnd = rem && rem.candles.length ? rem.candles[rem.candles.length-1].c : null;
  const drift = S.price && end ? (S.price-end.c)/end.c*100 : null;
  let h = '<div class="fc-grid">';
  h += tile(stale ? "Live remainder end" : "Preserved forecast end", stale ? fmt$(remEnd || S.price) : end ? fmt$(end.c) : "building",
    stale ? "preserved forecast stale, kept for grading only" : cur ? (cur.partial?"preserved remainder (graded at close)":"preserved at window open (graded at close)") : saved+"/8 windows", "");
  const driftShown = stale && (remEnd || S.price) ? (S.price-(remEnd || S.price))/(remEnd || S.price)*100 : drift;
  h += tile("Live vs forecast", driftShown==null?"—":(driftShown>=0?"+":"")+driftShown.toFixed(2)+"%", driftShown==null?"":stale?"vs live remainder end":"vs preserved forecast end", driftShown==null?"":driftShown>=0?"good":"bad");
  h += tile("Next window", next ? pctDisp(next.confidence)+"% conf" : "—", next ? next.neighbors+" similar · "+(next.lockedAt?"locked":"refreshing") : "no forecast yet", "");
  h += tile("Remainder end", rem && rem.candles.length ? fmt$(rem.candles[rem.candles.length-1].c) : "—", "live, not graded", "");
  h += tile("Direction acc.", cal.n ? Math.round(cal.hit*100)+"% · "+cal.n+" graded" : "—", cal.n ? (cal.n<20?"small sample · ":"")+cal.n+" graded forecasts" : "awaiting first grade", cal.n ? (cal.n<20?"bad":cal.hit>=0.5?"good":"bad") : "");
  h += tile("Path error", cal.n ? (cal.mae*100).toFixed(2)+"%" : "—", cal.n ? "bias "+(cal.correction*100>=0?"+":"")+(cal.correction*100).toFixed(3)+"%" : "", "");
  h += tile("Wrong candles", cal.totalWrong||0, "stored for learning", "");
  h += tile("Model snapshots", snapCal.n ? Math.round(snapCal.hit*100)+"%" : "—", snapCal.n ? snapCal.n+" snapshots" : "none yet", snapCal.n?(snapCal.hit>=0.5?"good":"bad"):"");
  h += tile("Saved windows", usable+"/"+WH2.rows.length, "with price paths", "");
  const trustV = cal.trust==null?0.7:cal.trust, trustMin = (+ST.fcTrustMin||50);
  h += tile("Forecast trust", cal.n ? Math.round(trustV*100)+"% · "+cal.n+" graded" : "—",
    cal.n ? (cal.n<20?"small sample · ":"") + (trustV*100 < trustMin ? "shrunk to model · " : "") + "dir "+Math.round(cal.hit*100)+"% · path "+(cal.mae*100).toFixed(2)+"% · wrong "+(cal.wrongRate==null?"—":Math.round(cal.wrongRate*100)+"%")
          : "awaiting graded calls",
    cal.n ? (cal.n<20?"bad":trustV>=0.65?"good":trustV*100<trustMin?"bad":"") : "");
  h += tile("Last graded end", cal.lastPredEnd != null ? fmt$(cal.lastPredEnd, 0) + " → " + (cal.lastActualEnd != null ? fmt$(cal.lastActualEnd, 0) : "—") : "—",
    cal.endMae != null ? "avg end error " + (cal.endMae*100).toFixed(2) + "% · scale ×" + (cal.endScale||1).toFixed(2) : "awaiting graded line", "");
  { const quota = window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil;
    const qp = window.__lpQuoteProxy, proxySet = !!(qp && ST.quoteProxyMode !== "off" && qp.valid(ST.quoteProxyUrl));
    const route = proxySet && qp ? qp.route().mode : "worker";
    if (route === "proxy") h += tile("Worker API", quota ? "quotes via proxy" : "online", quota ? "Cloudflare limit · sync paused, quotes OK · Worker saved ~5.7k/day" : "Quotes via proxy · Worker saved ~5.7k/day", "good");
    else if (route === "fallback") h += tile("Worker API", quota ? "local-only" : "online", "Quote proxy down · Worker fallback" + (quota ? " · Cloudflare limit" : ""), quota ? "bad" : "");
    else h += tile("Worker API", quota ? "local-only" : "online", quota ? "Cloudflare limit, auto-retry" : "quotes/sync available", quota ? "bad" : "good"); }
  return h + '</div>';
}

function histStatus() {
  const e = $("#s_hstat"); if (!e) return;
  e.textContent = WH2.n < 40 ? WH2.n + " usable windows (needs 40 before the prior starts to help)" : WH2.n + " windows · up " + Math.round(WH2.pUp * 100) + "%" + (WH2.pAfterUp != null ? " · after UP " + Math.round(WH2.pAfterUp * 100) + "%" : "") + (WH2.pAfterDn != null ? " · after DOWN " + Math.round(WH2.pAfterDn * 100) + "%" : "");
}
function SIG() { try { if (ST.useHist !== false && WH2.sig) { const w = clamp(WH2.n / (WH2.n + 150), 0, 0.35); return (1 - w) * S.sigma + w * WH2.sig; } } catch (e) {} return S.sigma; }
var GS = {cur: null, pend: [], rows: []};
try { GS.rows = JSON.parse(localStorage.getItem("btc15_gscore") || "[]"); } catch (e) {}
function ghostSec() { return ST.ghost !== false ? clamp(+ST.ghostMin || 15, 1, 15) * 60 : 0; }
// ghost forecast: expected path to this close, then the next window, with 50% / 80% bands
function ghostForecast(now) {
  if (ST.ghost === false || S.price == null || S.strike == null || S.range === 5) return null;
  try {
    const sg = SIG(), W = 900, m = model(now), left = Math.max(S.close - now, 0), AR = arrowForecast(now);
    const pc = AR && AR.pred != null ? AR.pred : S.price;
    const pu = WH2.n >= 40 ? (WH2.pAfterUp != null && WH2.pAfterDn != null ? m.p * WH2.pAfterUp + (1 - m.p) * WH2.pAfterDn : WH2.pUp) : 0.5;
    const mu = probit(clamp(pu, 0.3, 0.7)) * sg * Math.sqrt(W), pts = [];
    for (let t = now; t <= S.close + ghostSec(); t += 30) {
      const c = t <= S.close ? S.price + (pc - S.price) * (left > 0 ? (t - now) / left : 1) : pc * Math.exp(mu * (t - S.close) / W);
      const sd = sg * Math.sqrt(Math.max(t - now, 1)) * c;
      pts.push({t, c, d1: sd * 0.674, d2: sd * 1.282});
    }
    const e = pts[pts.length - 1]; GS.cur = {for: S.close + W, c: pc * Math.exp(mu), d1: sg * Math.sqrt(Math.max(S.close + W - now, 1)) * pc * 0.674, d2: sg * Math.sqrt(Math.max(S.close + W - now, 1)) * pc * 1.282, pu};
    pts.pu = pu; return pts;
  } catch (e) { return null; }
}
function ghostScore() {
  try {
    const keep = [];
    for (const p of GS.pend) { if (p.for === S.close) { const d = Math.abs(S.price - p.c); GS.rows.push({t: S.close, h1: d <= p.d1 ? 1 : 0, h2: d <= p.d2 ? 1 : 0, ok: Math.abs(p.pu - 0.5) < 0.005 ? null : ((p.pu > 0.5) === (S.price >= S.strike) ? 1 : 0)}); } else if (p.for > S.close) keep.push(p); }
    GS.pend = keep; if (GS.cur && GS.cur.for === S.close + 900) GS.pend.push(GS.cur);
    GS.rows = GS.rows.slice(-300); localStorage.setItem("btc15_gscore", JSON.stringify(GS.rows)); ghostStat();
  } catch (e) {}
}
function ghostStat() {
  const e = $("#s_gstat"); if (!e) return; const r = GS.rows, n = r.length, pc = (k) => Math.round(100 * r.filter((x) => x[k] === 1).length / Math.max(1, r.filter((x) => x[k] != null).length));
  e.textContent = n < 5 ? n + " forecasts scored so far (needs a few dozen to mean anything)" : n + " scored · price inside the 50% band " + pc("h1") + "% (ideal ~50) · inside the 80% band " + pc("h2") + "% (ideal ~80) · lean right " + pc("ok") + "% (50 = no edge)";
}
function CC(k, d) { return ST.cc && ST[k] != null && ST[k] !== "" ? ST[k] : d; }
function pathOf(open) {
  const out = new Array(16).fill(null);
  // 1) Recorded/saved window path — the authoritative minute path if present.
  const saved = (WH2.rows || []).find(w => (w.open || (w.close - 900)) === open);
  if (saved) {
    let path = saved.path;
    if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { path = null; } }
    if (Array.isArray(path)) for (let i = 0; i < Math.min(16, path.length); i++)
      if (path[i] != null && isFinite(+path[i]) && +path[i] > 0) out[i] = Math.round(+path[i] * 100) / 100;
  }
  // 2) Fill gaps from live ticks.
  for (let i = 0; i <= 15; i++) {
    if (out[i] != null) continue;
    const t = open + i * 60; let best = null, bd = 46;
    for (let j = S.ticks.length - 1; j >= 0; j--) { const d = Math.abs(S.ticks[j][0] - t); if (d < bd) { bd = d; best = S.ticks[j][1]; } else if (S.ticks[j][0] < t - 46) break; }
    if (best != null) out[i] = Math.round(best * 100) / 100;
  }
  // 3) Fill remaining gaps from Coinbase candles.
  for (let i = 0; i <= 15; i++) {
    if (out[i] != null) continue;
    const t = open + i * 60;
    const c = i === 0 ? S.candles.find((x) => x[0] === t) : S.candles.find((x) => x[0] === t - 60);
    if (c) out[i] = i === 0 ? c[1] : c[2];
  }
  return out.filter((v) => v != null).length >= 12 ? out : null;
}
function momentum() {
  const look = 180, now = nowS(), old = S.ticks.find(([t]) => t >= now - look - 5);
  if (!old || S.price == null || now - old[0] > look + 60) return null;
  const z = Math.log(S.price / old[1]) / (SIG() * Math.sqrt(look)), th = +ST.momZ || 1.5;
  return {z, tag: z >= th ? "PUMP" : z <= -th ? "DUMP" : "CALM"};
}
function momHist(tag) {
  const key = WH2.n + "|" + (ST.momZ || 1.5) + "|" + tag;
  if (WH2.mc && WH2.mc.key === key) return WH2.mc.v;
  let n = 0, c = 0; const sg = SIG() * Math.sqrt(180), th = +ST.momZ || 1.5, sgn = tag === "PUMP" ? 1 : -1;
  for (const x of WH2.by.values()) {
    let p = x.path; if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = null; } } if (!Array.isArray(p)) continue;
    for (let i = 3; i <= 12; i++) { if (p[i] == null || p[i - 3] == null || p[i + 3] == null) continue; if (Math.log(p[i] / p[i - 3]) / sg * sgn >= th) { n++; if ((p[i + 3] - p[i]) * sgn > 0) c++; } }
  }
  const v = n >= 15 ? {n, cont: c / n} : null; WH2.mc = {key, v}; return v;
}
function renderMom() {
  let e = $("#momBadge");
  if (!e) { e = document.createElement("span"); e.id = "momBadge"; e.style.cssText = "margin-left:8px;font-size:12px;font-weight:700"; $("#chartNow").insertAdjacentElement("afterend", e); }
  const mo = ST.showMom === false ? null : momentum();
  if (!mo) { e.textContent = ""; return; }
  const hs = mo.tag !== "CALM" ? momHist(mo.tag) : null;
  const contPct = hs ? Math.round(hs.cont * 100) : null;
  const contTxt = hs ? " · kept going " + contPct + "% (" + hs.n + " cases)" : "";
  if (mo.tag === "PUMP") e.textContent = "Pumps like this faded " + (hs ? Math.round((1 - hs.cont) * 100) : 0) + "% of the time" + contTxt;
  else if (mo.tag === "DUMP") e.textContent = "Dumps like this bounced " + (hs ? Math.round((1 - hs.cont) * 100) : 0) + "% of the time" + contTxt;
  else e.textContent = "Price is calm — no clear directional bias" + contTxt;
  e.style.color = mo.tag === "PUMP" ? "var(--up)" : mo.tag === "DUMP" ? "var(--dn)" : "var(--mut)";
}
function histP() {
  if (ST.useHist === false || WH2.n < 40) return null;
  const pv = WH2.by.get(S.open);
  let base = WH2.pUp;
  if (pv && pv.up === 1 && WH2.pAfterUp != null) base = WH2.pAfterUp;
  else if (pv && pv.up === 0 && WH2.pAfterDn != null) base = WH2.pAfterDn;
  const hb = WH2.byHour && WH2.byHour[new Date().getHours()];
  if (hb && hb[1] >= 12) { const hp = (hb[0] + 5) / (hb[1] + 10); base = base * 0.75 + hp * 0.25; }
  return base;
}
const autoHoldQ = (q) => q.auto && q.amode && q.amode !== "signal" && q.amode !== "scalp";
function roll(now) {
  const o = Math.floor(now / WINDOW) * WINDOW, c = o + WINDOW;
  if (S.close === c) return;
  let strike = null, src = "";
  if (S.close !== null) {
    const w = S.ticks.filter(([t]) => t >= o - 60 && t <= o);
    if (w.length >= 3) { strike = avg(w.map((x) => x[1])); src = "avg"; }
  }
  if (strike === null) { const cd = S.candles.find((x) => x[0] === o); if (cd) { strike = cd[1]; src = "candle"; } }
  if (strike === null && S.price != null) { strike = S.price; src = "live"; }
  if (strike === null) return;
  const hadWindow = S.close !== null;
  if (hadWindow && S.price != null) { scoreWindowPrediction(S.open); ghostScore(); }
  if (hadWindow && S.price != null) histSave({close: S.close, open: S.open, strike: S.strike, end: S.price, up: S.price >= S.strike ? 1 : 0, sigma: S.sigma, strikeSrc: S.strikeSrc, path: pathOf(S.open), snap: V.snap && V.snap.close === S.close ? V.snap : null, quote_up: (S.kq && S.kq.yesAsk > 0 ? S.kq.yesAsk / 100 : null), flags: JSON.stringify({pat: (typeof PAT !== 'undefined' && PAT && PAT.list ? PAT.list.slice(0,6).map(x => x.name || x.id || String(x)) : []), whale: (typeof WH !== 'undefined' && WH ? (WH.lean || null) : null)})});
  S.open = o; S.close = c; S.strike = strike; S.strikeSrc = src;
  setTimeout(refreshWindowPrediction, 500);
  if (hadWindow) setTimeout(loadCandles, 4000);
  setTimeout(() => loadKalshi(true), 400);
  dirty = true;
}
function erf(x) {
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
function model(now) {
  if (S.price == null || S.strike == null) return null;
  const left = Math.max(S.close - now, 0);
  const te = Math.max(left, 2);
  const z = Math.log(S.price / S.strike) / (SIG() * Math.sqrt(te));
  const pm = 0.5 * (1 + erf(z / Math.SQRT2));
  let pk = null;
  if (kFresh(now)) { const {yb, ya} = K.m; if (yb != null && ya != null && ya > yb && ya - yb <= 10) pk = (yb + ya) / 200; }
  const base = pk == null ? pm : clamp(W_MODEL * pm + (1 - W_MODEL) * pk, 0.01, 0.99);
  let p = base;
  // pattern nudge: fades out as the window closes and when the odds are already lopsided
  try {
    if (ST.patBlend !== false && PS.res && PS.res.pUp != null) {
      p = clamp(base + (PS.res.pUp - 0.5) * 0.5 * clamp(left / 300, 0, 1) * 4 * base * (1 - base), 0.01, 0.99);
    }
  } catch (e) {}
  try { const hp = histP(); if (hp != null) p = clamp(p + (hp - 0.5) * 0.5 * clamp(left / 600, 0, 1) * 4 * p * (1 - p), 0.01, 0.99); } catch (e) {}
  return {left, pm, pk, base, p};
}

// ---------- call check: win odds, hold vs scalp ----------
function randn() { let u = 0; while (!u) u = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); }
function probit(p) {
  const q = p < 0.5 ? p : 1 - p, t = Math.sqrt(-2 * Math.log(q));
  const x = t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t ** 3);
  return p < 0.5 ? -x : x;
}
function analyze(side, c, m, tp, now, feeOn) {
  const up = side === "UP", sg = SIG(), left = m.left, dt = 10, N = 300;
  const x0 = probit(clamp(m.p, 0.005, 0.995)) * sg * Math.sqrt(Math.max(left, 2));
  // Bid-based scalp: simulated fair must clear goal + half-spread + exit
  // slippage (never the ask). Legacy mode keeps the old half-spread only.
  const hs = (kFresh(now) && K.m.ya != null && K.m.yb != null ? clamp((K.m.ya - K.m.yb) / 2, 0.5, 5) : 1) +
    (realisticOn() ? lpSlipC(ST.slipC, left) : 0);
  const steps = Math.max(1, Math.floor(left / dt)), useFee = feeOn == null ? $("#fee").checked : feeOn, fee = (q) => useFee ? 7 * q * (1 - q) : 0;
  const goal = c + tp, e = fee(c / 100), xf = fee(Math.min(goal, 99) / 100);
  let h = 0;
  for (let i = 0; i < N; i++) {
    let x = x0, hit = false;
    for (let k = 1; k <= steps; k++) {
      x += sg * Math.sqrt(dt) * randn();
      if (!hit && k < steps) {
        const pu = 0.5 * (1 + erf(x / (sg * Math.sqrt(Math.max(left - k * dt, 2))) / Math.SQRT2));
        if ((up ? pu : 1 - pu) * 100 - hs >= goal) hit = true;
      }
    }
    if (hit) h++;
  }
  const pw = clamp(up ? m.p : 1 - m.p, 0, 1), ph = h / N;
  const evH = pw * 100 - c - e;
  const evS = ph * (tp - xf) + (1 - ph) * (pw * 100 - c) - e;
  return {pw, ph, evH, evS, tp, c};
}
const sg$ = (n) => (n >= 0 ? "+" : "") + n.toFixed(1) + "¢";
const plan = (a) => Math.max(a.evH, a.evS) <= 0 ? "SKIP" : a.evS > a.evH + 0.3 ? "SCALP" : "HOLD";
const tier = (p) => p >= 0.75 ? "Strong" : p >= 0.6 ? "Likely" : p >= 0.45 ? "Coin flip" : p >= 0.3 ? "Unlikely" : "Long shot";
const anText = (a) => "Win " + (a.pw * 100).toFixed(0) + "% (" + ((1 - a.pw) * 100).toFixed(0) + "% it loses) · scalp +" + a.tp + "¢ hit " + (a.ph * 100).toFixed(0) + "% · EV hold " + sg$(a.evH) + " / scalp " + sg$(a.evS) + " → " + plan(a);
function renderCalls(m, now, tp) {
  const box = $("#calls"), stake = parseFloat($("#stake").value) || 10, left = fmtLeft(m.left);
  const rs = ["UP", "DOWN"].map((side) => { const c = effAskC(side, m, now), a = analyze(side, c, m, tp, now); return {side, c, a, od: odds(side, c, stake), pl: plan(a)}; });
  const top = rs.reduce((x, y) => Math.max(y.a.evH, y.a.evS) > Math.max(x.a.evH, x.a.evS) ? y : x);
  const topEv = Math.max(top.a.evH, top.a.evS);
  CALLS = {rs, top, topEv, tp, close: S.close};
  $("#cmSub").textContent = "Live odds · " + left + " left · $" + stake + " stake";
  const chip = $("#cmChip"); chip.textContent = topEv > 0 ? "edge found" : "no edge"; chip.className = "chip " + (topEv > 0 ? "g" : "");
  const kdiff = (m.pk == null || ST.showKdiff === false) ? "" : " Model " + (m.pm * 100).toFixed(0) + "% vs Kalshi " + (m.pk * 100).toFixed(0) + "% for UP.";
  const bb = bestBet(m);
  const leanSide = m.p >= 0.5 ? "UP" : "DOWN", leanPct = Math.round(Math.max(m.p, 1 - m.p) * 100);
  const leanLab = '<span class="chip ' + (m.p >= 0.5 ? "g" : "r") + '">Model lean ' + leanSide + ' ' + leanPct + '%</span>';
  const betLab = bb ? '<span class="chip ' + (bb.verdict === "GO" ? "g" : "a") + '">Best bet ' + bb.side + ' ' + (bb.edgeAfterFees >= 0 ? "+" : "") + (bb.edgeAfterFees*100).toFixed(1) + '¢ edge · ' + bb.verdict + '</span>' : '<span class="chip a">Best bet —</span>';
  let html = '<div class="best"><div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:6px">' + leanLab + betLab + '</div>' +
    '<span class="chip ' + (topEv > 0 ? "g" : "a") + '">' + (topEv > 0 ? top.pl : "SKIP") + '</span><span>' +
    (topEv > 0 ? "<b>" + top.side + "</b> has the best fee-adjusted edge: " + (top.pl === "SCALP" ? "grab a quick +" + tp + "¢" : "hold to the close") + ", about " + sg$(topEv) + " per contract." : "<b>No edge right now.</b> Both sides are priced at or above their win chance.") + kdiff + "</span></div>";
  const upPct = pctDisp(m.p), downPct = 100 - upPct;
  const predictedSide = m.p >= 0.5 ? "UP" : "DOWN";
  const predictedPct = Math.max(upPct, downPct);
  const projected = S.strike * Math.exp(probit(clamp(m.p, 0.01, 0.99)) * SIG() * Math.sqrt(Math.max(m.left - 30, 2)));
  html += '<div class="predline"><div><b>Model lean: ' + predictedSide + '</b><small>' +
    predictedPct + '% model probability · estimated BTC close ' + fmt$(projected) + ' · target ' + fmt$(S.strike) +
    '</small></div><div class="pred-pct">' + predictedPct + '%</div></div>';
  html += '<div class="cgrid">';
  for (const r of rs) {
    const {side, c, a, od, pl} = r, up = side === "UP", pw = a.pw * 100, edge = pw - od.be, evD = od.n * a.evH / 100;
    const plc = pl === "HOLD" ? "g" : pl === "SCALP" ? "a" : "";
    const why = pl === "HOLD" ? "Holding to the close pays best." : pl === "SCALP" ? "A quick <em>+" + a.tp + "¢</em> exit beats holding." : "Price is too high for the odds.";
    html += '<div class="cc ' + (up ? "up" : "dn") + '"><div class="cc-top"><span class="cc-side">' + (up ? "▲ UP" : "▼ DOWN") + '</span><span class="chip ' + plc + '">' + pl + '</span></div>' +
      '<div><div class="cc-pw"><b>' + pw.toFixed(0) + '%</b><span>' + tier(a.pw).toLowerCase() + '</span></div>' +
      '<div class="meter"><i style="width:' + clamp(pw, 0, 100) + '%"></i><u style="left:' + clamp(od.be, 0, 100) + '%"></u></div>' +
      '<div class="mlab"><span>win chance</span><span>break-even ' + od.be.toFixed(0) + '%</span></div></div>' +
      '<div class="tiles">' +
      '<div class="tile"><span>If it wins</span><b class="win">' + pc(od.win) + '</b></div>' +
      '<div class="tile"><span>If it loses</span><b class="lose">-100%</b></div>' +
      '<div class="tile"><span>Edge</span><b class="' + (edge >= 0 ? "win" : "lose") + '">' + (edge >= 0 ? "+" : "") + edge.toFixed(0) + ' pts</b></div>' +
      '<div class="tile"><span>Price</span><b>' + c + '¢</b></div>' +
      '<div class="tile"><span>Hold EV</span><b class="' + (evD >= 0 ? "win" : "lose") + '">' + sgn$(evD) + '</b></div>' +
      '<div class="tile"><span>Scalp +' + a.tp + '¢</span><b>' + (a.ph * 100).toFixed(0) + '% hit</b></div></div>' +
      '<div class="cc-why">' + why + '</div></div>';
  }
  box.innerHTML = html + "</div>";
}
const feeOnFor = (q) => q && q.feeOn != null ? !!q.feeOn : !!(q && (q.fee || 0) > 0);
function runAnalysis(m, now) {
  if (m.left < 5) return;
  const tp = clamp(parseInt($("#tp").value, 10) || 5, 1, 40);
  renderCalls(m, now, tp);
  for (const q of A.pos) if (q.status === "open" && q.close === S.close) AN.set(q.id, analyze(q.side, q.c, m, tp, now, feeOnFor(q)));
}
function odds(side, c, stake) {
  const f = lpEntryFill({stake, ask: c, realistic: false, feeOn: $("#fee").checked});
  const n = Math.max(1, f.n || 1), cost = n * c / 100, fee = $("#fee").checked ? feeFor(n, c) : 0, basis = cost + fee;
  return {n, basis, leftover: Math.max(0, stake - basis), be: basis / n * 100, win: (n - basis) / basis * 100, winD: n - basis, lose: -100, loseD: -basis};
}
const fmtLeft = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
const pc = (x) => (x >= 0 ? "+" : "") + x.toFixed(0) + "%";

// ---------- pattern predictions ----------
const PS = {key: "", res: null};
function emaArr(a, k) { const al = 2 / (k + 1), out = []; let e = a[0]; for (const x of a) { e = e + al * (x - e); out.push(e); } return out; }
function buildInd(cs) {
  const cl = cs.map((x) => x.c), n = cl.length, rsi = new Array(n).fill(50), sma = new Array(n).fill(null), sd = new Array(n).fill(null);
  let ag = 0, al = 0;
  for (let i = 1; i < n; i++) {
    const ch = cl[i] - cl[i - 1], g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i <= 14) { ag += g / 14; al += l / 14; } else { ag = (ag * 13 + g) / 14; al = (al * 13 + l) / 14; }
    if (i >= 14) rsi[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  for (let i = 19; i < n; i++) { const w = cl.slice(i - 19, i + 1), mu = avg(w); sma[i] = mu; sd[i] = Math.sqrt(avg(w.map((x) => (x - mu) ** 2))); }
  const atr = cs.map((x, i) => i < 13 ? null : avg(cs.slice(i - 13, i + 1).map((y) => y.h - y.l)));
  return {cs, cl, e9: emaArr(cl, 9), e21: emaArr(cl, 21), rsi, sma, sd, atr, pv: {}};
}
const PATS = [
  {id: "run", name: "3-candle run", det: (D, i) => { const c = D.cl; return c[i] > c[i - 1] && c[i - 1] > c[i - 2] && c[i - 2] > c[i - 3] ? 1 : c[i] < c[i - 1] && c[i - 1] < c[i - 2] && c[i - 2] < c[i - 3] ? -1 : 0; },
    say: (d) => d > 0 ? "Three higher closes in a row, momentum building up." : "Three lower closes in a row, momentum building down."},
  {id: "ema", name: "Trend (EMA 9/21)", det: (D, i) => { const x = (D.e9[i] - D.e21[i]) / D.cl[i]; return x > 0.00015 ? 1 : x < -0.00015 ? -1 : 0; },
    say: (d) => d > 0 ? "Fast average is above the slow one: uptrend." : "Fast average is below the slow one: downtrend."},
  {id: "rsi", name: "RSI extreme", det: (D, i) => D.rsi[i] < 30 ? 1 : D.rsi[i] > 70 ? -1 : 0,
    say: (d) => d > 0 ? "Oversold after a sharp drop, a bounce is common." : "Overbought after a sharp run, a pullback is common."},
  {id: "bb", name: "Band stretch", det: (D, i) => D.sd[i] == null ? 0 : D.cl[i] < D.sma[i] - 2 * D.sd[i] ? 1 : D.cl[i] > D.sma[i] + 2 * D.sd[i] ? -1 : 0,
    say: (d) => d > 0 ? "Price is stretched below its 20-minute band." : "Price is stretched above its 20-minute band."},
  {id: "eng", name: "Engulfing candle", det: (D, i) => { const a = D.cs[i - 1], b = D.cs[i]; if (b.c > b.o && a.c < a.o && b.c >= a.o && b.o <= a.c) return 1; if (b.c < b.o && a.c > a.o && b.c <= a.o && b.o >= a.c) return -1; return 0; },
    say: (d) => d > 0 ? "A green candle swallowed the last red one." : "A red candle swallowed the last green one."},
  {id: "wick", name: "Hammer / shooting star", det: (D, i) => { const b = D.cs[i], r = b.h - b.l, body = Math.abs(b.c - b.o); if (r <= 0 || body < r * 0.05) return 0; const top = Math.max(b.o, b.c), bot = Math.min(b.o, b.c);
      if (bot - b.l >= 2 * body && (top - b.l) / r > 0.6) return 1; if (b.h - top >= 2 * body && (bot - b.l) / r < 0.4) return -1; return 0; },
    say: (d) => d > 0 ? "Long lower wick: sellers pushed down and got rejected." : "Long upper wick: buyers pushed up and got rejected."},
  {id: "brk", name: "20-min breakout", det: (D, i) => { let hi = -Infinity, lo = Infinity; for (let k = i - 20; k < i; k++) { hi = Math.max(hi, D.cs[k].h); lo = Math.min(lo, D.cs[k].l); } return D.cl[i] > hi ? 1 : D.cl[i] < lo ? -1 : 0; },
    say: (d) => d > 0 ? "Price just broke above the last 20 minutes' high." : "Price just broke below the last 20 minutes' low."}
];
PATS.push({id: "saw", name: "Sawtooth snap-back", det: (D, i) => {
    if (i < 30) return 0; const c = D.cl; let path = 0, ss = 0;
    for (let k = i - 29; k <= i; k++) { const d = c[k] - c[k - 1]; path += Math.abs(d); ss += d * d; }
    if (!path || Math.abs(c[i] - c[i - 30]) / path > 0.25) return 0;
    const sd1 = Math.sqrt(ss / 30), mv = c[i] - c[i - 3];
    if (!(sd1 > 0) || Math.abs(mv) < 1.5 * sd1 * Math.sqrt(3)) return 0;
    return mv < 0 ? 1 : -1; },
  say: (d) => d > 0 ? "Sharp drop inside a choppy, range-bound stretch. Moves like this have tended to snap back." : "Sharp spike inside a choppy, range-bound stretch. Moves like this have tended to fall back."});
function pivots(D, i) {
  if (D.pv[i]) return D.pv[i];
  const k = 3, hs = [], ls = [], cs = D.cs;
  for (let j = Math.max(k, i - 90); j <= i - k; j++) {
    let ph = true, pl = true;
    for (let q = j - k; q <= j + k; q++) { if (q === j) continue; if (cs[q].h >= cs[j].h) ph = false; if (cs[q].l <= cs[j].l) pl = false; }
    if (ph) hs.push({j, p: cs[j].h}); if (pl) ls.push({j, p: cs[j].l});
  }
  return (D.pv[i] = {hs, ls});
}
const lowBetween = (D, a, b) => Math.min(...D.cs.slice(a, b + 1).map((x) => x.l));
const highBetween = (D, a, b) => Math.max(...D.cs.slice(a, b + 1).map((x) => x.h));
const CHART = [
  {id: "dbl", name: "Double top / bottom", chart: 1, det: (D, i) => {
      const a = D.atr[i]; if (!a) return 0; const {hs, ls} = pivots(D, i);
      if (hs.length >= 2) { const h1 = hs[hs.length - 2], h2 = hs[hs.length - 1];
        if (i - h2.j <= 12 && h2.j - h1.j >= 4 && Math.abs(h1.p - h2.p) <= 0.8 * a && Math.min(h1.p, h2.p) - lowBetween(D, h1.j, h2.j) >= 1.5 * a && D.cl[i] < h2.p - 0.3 * a) return -1; }
      if (ls.length >= 2) { const l1 = ls[ls.length - 2], l2 = ls[ls.length - 1];
        if (i - l2.j <= 12 && l2.j - l1.j >= 4 && Math.abs(l1.p - l2.p) <= 0.8 * a && highBetween(D, l1.j, l2.j) - Math.max(l1.p, l2.p) >= 1.5 * a && D.cl[i] > l2.p + 0.3 * a) return 1; }
      return 0; },
    say: (d) => d > 0 ? "Price tested the same low twice and bounced: a double bottom." : "Price tested the same high twice and turned down: a double top."},
  {id: "hns", name: "Head & shoulders", chart: 1, det: (D, i) => {
      const a = D.atr[i]; if (!a) return 0; const {hs, ls} = pivots(D, i);
      if (hs.length >= 3) { const [s1, h, s2] = hs.slice(-3);
        if (i - s2.j <= 12 && h.p - s1.p >= 0.8 * a && h.p - s2.p >= 0.8 * a && Math.abs(s1.p - s2.p) <= 1.2 * a && D.cl[i] < s2.p - 0.2 * a) return -1; }
      if (ls.length >= 3) { const [s1, h, s2] = ls.slice(-3);
        if (i - s2.j <= 12 && s1.p - h.p >= 0.8 * a && s2.p - h.p >= 0.8 * a && Math.abs(s1.p - s2.p) <= 1.2 * a && D.cl[i] > s2.p + 0.2 * a) return 1; }
      return 0; },
    say: (d) => d > 0 ? "Inverse head & shoulders: a low between two higher lows, a classic bottom." : "Head & shoulders: a high between two lower highs, a classic top."},
  {id: "tri", name: "Triangle", chart: 1, det: (D, i) => {
      const a = D.atr[i]; if (!a) return 0; const {hs, ls} = pivots(D, i); if (hs.length < 3 || ls.length < 3) return 0;
      const H = hs.slice(-3), L = ls.slice(-3); if (i - Math.max(H[2].j, L[2].j) > 30) return 0;
      const flat = (A) => Math.max(...A.map((x) => x.p)) - Math.min(...A.map((x) => x.p)) <= 1.0 * a;
      if (flat(H) && L[1].p > L[0].p && L[2].p > L[1].p && L[2].p - L[0].p >= 1.0 * a) return 1;
      if (flat(L) && H[1].p < H[0].p && H[2].p < H[1].p && H[0].p - H[2].p >= 1.0 * a) return -1;
      return 0; },
    say: (d) => d > 0 ? "Ascending triangle: flat highs with rising lows, pressure up." : "Descending triangle: flat lows with falling highs, pressure down."},
  {id: "str", name: "Trend structure", chart: 1, det: (D, i) => {
      const a = D.atr[i]; if (!a) return 0; const {hs, ls} = pivots(D, i); if (hs.length < 2 || ls.length < 2) return 0;
      const h1 = hs[hs.length - 2], h2 = hs[hs.length - 1], l1 = ls[ls.length - 2], l2 = ls[ls.length - 1];
      if (h2.p - h1.p >= 0.5 * a && l2.p - l1.p >= 0.5 * a) return 1;
      if (h1.p - h2.p >= 0.5 * a && l1.p - l2.p >= 0.5 * a) return -1;
      return 0; },
    say: (d) => d > 0 ? "Higher highs and higher lows: a clean uptrend." : "Lower highs and lower lows: a clean downtrend."}
];
PATS.push(...CHART);
function runPatterns(now) {
  // Pattern backtest series: saved-window minute paths stitched with live candles
  // (candles win on overlap), so patterns learn from recorded history too.
  const byT = new Map();
  for (const w of (WH2.rows || [])) {
    let path = w.path;
    if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { path = null; } }
    if (!Array.isArray(path)) continue;
    for (let i = 1; i < path.length; i++) {
      const t = w.close - 900 + (i - 1) * 60, o = +path[i - 1], c = +path[i];
      if (path[i] != null && path[i - 1] != null && isFinite(o) && isFinite(c) && o > 0 && c > 0 && t + 60 <= now)
        byT.set(t, {t, o, c, h: Math.max(o, c), l: Math.min(o, c)});
    }
  }
  for (const c of S.candles) if (c[0] + 60 <= now)
    byT.set(c[0], {t: c[0], o: c[1], c: c[2], h: c[3] != null && isFinite(c[3]) ? c[3] : Math.max(c[1], c[2]), l: c[4] != null && isFinite(c[4]) ? c[4] : Math.min(c[1], c[2])});
  const cs = [...byT.values()].sort((a, b) => a.t - b.t).slice(-1200);
  if (cs.length < 60) return null;
  const m = model(now), H = ST.look === "auto" ? clamp(Math.ceil((m ? m.left : 900) / 60), 1, 15) : +ST.look, sig = PATS.map((p) => ST.pats[p.id] !== false ? 1 : 0).join(""), key = cs[cs.length - 1].t + "|" + H + "|" + cs.length + "|" + sig + "|" + ST.minN;
  if (PS.key === key) return PS.res;
  const D = buildInd(cs), last = cs.length - 1, rows = [];
  for (const P of PATS.filter((p) => ST.pats[p.id] !== false)) {
    let n = 0, hit = 0, nu = 0, hu = 0, nd = 0, hd = 0; const seq = [];
    for (let i = 25; i + H <= last; i++) {
      const d = P.det(D, i); if (!d) continue; const mv = D.cl[i + H] - D.cl[i]; if (mv === 0) continue;
      const ok = (mv > 0) === (d > 0); n++; if (ok) hit++; seq.push(ok ? 1 : 0);
      if (d > 0) { nu++; if (ok) hu++; } else { nd++; if (ok) hd++; }
    }
    const rn = Math.min(10, seq.length), rh = seq.slice(seq.length - rn).reduce((a, x) => a + x, 0);
    rows.push({id: P.id, name: P.name, dir: P.det(D, last), say: P.say, n, hit: n ? hit / n : null, hits: hit, nu, hu, nd, hd, rn, rh});
  }
  const act = rows.filter((r) => r.dir && r.n >= ST.minN);
  let pUp = 0.5;
  if (act.length) pUp = clamp(0.5 + avg(act.map((r) => r.dir * (r.hit - 0.5) * (r.n / (r.n + 25)))), 0.2, 0.8);
  PS.key = key; PS.res = {H, n: cs.length, rows, pUp, active: rows.filter((r) => r.dir).length, lastT: cs[last].t, lastC: cs[last].c};
  return PS.res;
}
function candleWaitText() {
  const n = S.candles.filter((c) => c[0] + 60 <= nowS()).length;
  return "Price history: " + n + "/60 one-minute candles" + (DBG.candleErr ? " · last candle fetch failed: " + DBG.candleErr + " · retrying automatically" : " · fetching from Coinbase REST…");
}
function renderPatterns(now) {
  const box = $("#pat"), R = runPatterns(now);
  if (!R) { $("#patSub").textContent = candleWaitText(); const pc = $("#patChip"); pc.textContent = "waiting"; pc.className = "chip a"; box.innerHTML = '<div class="empty">' + escapeHtml(candleWaitText()) + '</div>'; return; }
  const {H, n, rows, pUp} = R, m = model(now), dev = Math.abs(pUp - 0.5);
  const str = dev < 0.03 ? "No clear lean" : dev < 0.07 ? "Slight lean" : dev < 0.12 ? "Moderate lean" : "Strong lean";
  const dirT = dev < 0.03 ? "Neutral" : pUp > 0.5 ? "Leans UP" : "Leans DOWN", col = dev < 0.03 ? "var(--mut)" : pUp > 0.5 ? "var(--up)" : "var(--dn)";
  $("#patSub").textContent = "Next " + H + " min · tested on " + n + " minutes (candles + saved windows)";
  const pc2 = $("#patChip"); pc2.textContent = R.active + " active"; pc2.className = "chip " + (R.active ? (dev < 0.03 ? "a" : pUp > 0.5 ? "g" : "r") : "");
  const fillW = Math.abs(pUp - 0.5) * 200, fillL = pUp >= 0.5 ? 50 : 50 - fillW;
  let agree = "";
  if (m && dev >= 0.03) { const live = m.p > 0.5 ? "UP" : "DOWN", pat = pUp > 0.5 ? "UP" : "DOWN"; agree = live === pat ? "Live odds agree (" + live + " " + (Math.max(m.p, 1 - m.p) * 100).toFixed(0) + "%)." : "Live odds disagree: they favor " + live + " " + (Math.max(m.p, 1 - m.p) * 100).toFixed(0) + "%."; }
  let html = '<div class="lean"><div class="lean-top"><b style="color:' + col + '">' + dirT + '</b><span class="chip">' + str + ' · ' + (pUp * 100).toFixed(0) + '% UP</span></div>' +
    '<div class="lbar"><i style="left:' + fillL + '%;width:' + fillW + '%;background:' + col + '"></i><u></u></div>' +
    '<div class="lend"><span>DOWN</span><span>UP</span></div>' + (agree ? '<div class="tiny">' + agree + '</div>' : "") + '</div>';
  const act = rows.filter((r) => r.dir), quiet = rows.filter((r) => !r.dir);
  if (!rows.length) html += '<div class="empty">All patterns are switched off. Turn some on in Settings.</div>';
  else if (!act.length) html += '<div class="empty">No patterns firing right now. The market is in a quiet stretch.</div>';
  for (const r of act) {
    const up = r.dir > 0, good = r.hit != null && r.hit >= 0.5, P = PATS.find((x) => x.id === r.id);
    html += '<div class="prow"><div class="pdot ' + (up ? "u" : "d") + '">' + (up ? "▲" : "▼") + '</div><div class="pn">' + r.name + '</div>' +
      '<span class="chip ' + (r.n < ST.minN ? "" : good ? "g" : "r") + '">' + (r.hit == null ? "no history" : ST.patConf === false ? r.n + "× cases" : (r.hit * 100).toFixed(0) + "% · " + r.n + "×") + '</span>' +
      '<div class="ps">' + P.say(r.dir) + (r.n < ST.minN ? " Too few past cases to trust." : good ? "" : " It has not been working lately.") + '</div></div>';
  }
  if (quiet.length) html += '<div class="quiet"><span class="tiny">Not firing</span>' + quiet.map((r) => '<span class="chip">' + r.name + '</span>').join("") + '</div>';
  html += '<div class="tiny" style="margin-top:10px">Chips show how often that pattern was followed by a move in its direction over the next ' + H + ' min, on recent history. Small samples and past results do not predict the future. Estimates only.</div>';
  box.innerHTML = html;
}

// ---------- whale watch ----------
const WT = [];
const WH_KEY = "btc15_whale_v1";
const WH = (() => { try { const j = JSON.parse(localStorage.getItem(WH_KEY)); if (j && j.stats && j.stats.buy && j.stats.sell && Array.isArray(j.pend)) return j; } catch (e) {} return {stats: {buy: {w: 0, l: 0}, sell: {w: 0, l: 0}}, pend: [], seen: 0}; })();
const saveWH = () => { try { localStorage.setItem(WH_KEY, JSON.stringify(WH)); } catch (e) {} };
let WL = {dir: null, net: 0};
const usdK = (n) => { const a = Math.abs(n); return (n < 0 ? "-" : "") + "$" + (a >= 1e6 ? (a / 1e6).toFixed(2) + "M" : a >= 1e3 ? Math.round(a / 1e3) + "K" : Math.round(a)); };
const sgnK = (n) => (n >= 0 ? "+" : "") + usdK(n);
const agoT = (x) => x < 90 ? Math.max(0, Math.round(x)) + "s ago" : Math.round(x / 60) + "m ago";
function whaleProven() { const a = WH.stats.buy, b = WH.stats.sell, w = a.w + b.w, n = w + a.l + b.l; return n >= 20 && wilson(w, n) > 0.5; }
function onMatch(m) {
  const px = parseFloat(m.price), sz = parseFloat(m.size); if (!isFinite(px) || !isFinite(sz)) return;
  DBG.matchCount++; DBG.lastMatchAt = nowS();
  const t = m.time ? Date.parse(m.time) / 1000 : nowS();
  WT.push([isFinite(t) ? t : nowS(), m.side === "sell" ? 1 : -1, px * sz, px]);
  if (WT.length > 8000) WT.splice(0, WT.length - 8000);
}
function sweeps(since) {
  const out = []; let cur = null;
  for (const [t, d, usd, px] of WT) {
    if (t < since) continue;
    if (cur && d === cur.d && t - cur.t1 <= 1.5) { cur.usd += usd; cur.t1 = t; cur.pv += px * usd; }
    else { if (cur) out.push(cur); cur = {d, t0: t, t1: t, usd, pv: px * usd}; }
  }
  if (cur) out.push(cur);
  for (const x of out) x.px = x.pv / x.usd;
  return out;
}
function flow(since) { let b = 0, sl = 0; for (const x of WT) if (x[0] >= since) { if (x[1] > 0) b += x[2]; else sl += x[2]; } return {b, s: sl, net: b - sl}; }
function tickAt(t) { let best = null, bd = 1e9; for (let i = S.ticks.length - 1; i >= 0; i--) { const d = Math.abs(S.ticks[i][0] - t); if (d < bd) { bd = d; best = S.ticks[i]; } else if (S.ticks[i][0] < t - 30) break; } return bd <= 20 ? best[1] : null; }
function trackWhales(now, big) {
  let ch = false;
  for (const x of big) if (x.t1 < now - 2 && x.t1 > WH.seen) { WH.pend.push({d: x.d, px: x.px, t: x.t1}); WH.seen = Math.max(WH.seen, x.t1); ch = true; }
  const keep = [];
  for (const q of WH.pend) {
    if (now < q.t + 305) { keep.push(q); continue; }
    const p2 = tickAt(q.t + 300); ch = true;
    if (p2 == null) { if (now - q.t < 900) keep.push(q); continue; }
    const mv = p2 - q.px; if (mv === 0) continue;
    const st = q.d > 0 ? WH.stats.buy : WH.stats.sell;
    if ((mv > 0) === (q.d > 0)) st.w++; else st.l++;
  }
  WH.pend = keep.slice(-100);
  if (ch) saveWH();
}
function renderWhales(now) {
  const box = $("#whale"), big = sweeps(now - 900).filter((x) => x.usd >= ST.whale);
  trackWhales(now, big);
  const net = big.filter((x) => x.t1 > now - 180).reduce((a, x) => a + x.d * x.usd, 0);
  WL = {dir: Math.abs(net) >= ST.whale ? (net > 0 ? "UP" : "DOWN") : null, net};
  const live = S.wsOk && DBG.matchCount > 0, chip = $("#whaleChip");
  chip.textContent = !live ? "no feed" : WL.dir ? (WL.dir === "UP" ? "whale buying" : "whale selling") : "quiet";
  chip.className = "chip " + (!live ? "" : WL.dir ? (WL.dir === "UP" ? "g" : "r") : "");
  $("#whaleSub").textContent = "Bursts over " + usdK(ST.whale) + " · last 15 min";
  if (!live) {
    const why = !S.wsOk ? "Coinbase websocket is down/reconnecting" + (DBG.wsErr ? ": " + DBG.wsErr : "") :
      "Coinbase websocket is up, but no trade prints (matches) received yet this session";
    box.innerHTML = '<div class="empty">Whale Watch waiting: ' + escapeHtml(why) + '. Trade prints seen: ' + DBG.matchCount + '. Price can be live from ticker messages while this panel is still empty.</div>';
    return;
  }
  const f1 = flow(now - 60), f5 = flow(now - 300), mx = big.reduce((a, x) => !a || x.usd > a.usd ? x : a, null);
  const rec = (st) => st.w + st.l ? st.w + "/" + (st.w + st.l) : "—";
  const col = (n) => n >= 0 ? "win" : "lose";

  let html = '<div class="tiles">' +
    '<div class="tile"><span>Net buying, 1 min</span><b class="' + col(f1.net) + '">' + sgnK(f1.net) + '</b></div>' +
    '<div class="tile"><span>Net buying, 5 min</span><b class="' + col(f5.net) + '">' + sgnK(f5.net) + '</b></div>' +
    '<div class="tile"><span>Biggest burst, 15 min</span><b>' + (mx ? (mx.d > 0 ? "BUY " : "SELL ") + usdK(mx.usd) : "—") + '</b></div>' +
    '<div class="tile"><span>Whale calls right, 5 min</span><b>▲ ' + rec(WH.stats.buy) + ' · ▼ ' + rec(WH.stats.sell) + '</b></div></div>';
  if (big.length) {
    html += '<div class="tsec">Recent whales</div><div>' + big.slice(-8).reverse().map((x) => '<div class="trow">' + (ST.whaleChips === false ? "" : '<span class="chip ' + (x.d > 0 ? "g" : "r") + '">' + (x.d > 0 ? "BUY" : "SELL") + '</span>') + '<span><b>' + usdK(x.usd) + '</b> at $' + Math.round(x.px).toLocaleString() + '</span><span class="r tiny">' + agoT(now - x.t1) + '</span></div>').join("") + '</div>';
  } else html += '<div class="empty" style="margin-top:8px">No bursts over ' + usdK(ST.whale) + ' in the last 15 min.</div>';
  html += '<div class="tiny" style="margin-top:10px">Counts fills on Coinbase only. Calls right = price moved the whale\'s way 5 min later. Proven: ' + (whaleProven() ? "yes" : "not yet") + '.</div>';
  box.innerHTML = html;
}

// ---------- forecaster module card ----------
function scoreToPath(f) {
  // Reconstruct the forecast path as absolute prices (index 0 = anchor minute).
  const out = new Array(16).fill(null);
  if (!f || !Array.isArray(f.candles)) return out;
  const startIdx = f.partial ? clamp(Math.floor(((f.candles[0] && f.candles[0].t) || f.for) - f.for) / 60, 0, 14) : 0;
  out[startIdx] = f.anchor != null ? f.anchor : (f.candles[0] && f.candles[0].c);
  f.candles.forEach((c, i) => { out[startIdx + i + 1] = c.c; });
  return out;
}
function renderForecaster(now) {
  const box = $("#forecaster"), sub = $("#fcSub"), chip = $("#fcChip");
  if (!box) return;
  const cal = forecastCalibration();
  const cur = PRED_HIST.find((f) => f.for === S.open);
  const next = PRED && PRED.for === S.close ? PRED : PRED_HIST.find((f) => f.for === S.close && !f.partial);
  const f = next || cur;
  const latestGraded = [...PRED_HIST].reverse().find((x) => x.res && x.res.candleErrs && x.res.candleErrs.some(Number.isFinite));
  const curErrs = latestGraded ? latestGraded.res.candleErrs : null;
  const wrong = wrongCandleCount(curErrs);
  const graded = PRED_HIST.filter((x) => x.res && !x.partial).length;
  const cmpBtn = $("#fcCompareBtn");
  if (cmpBtn) { cmpBtn.classList.toggle("on", FC_COMPARE); cmpBtn.setAttribute("aria-pressed", FC_COMPARE ? "true" : "false"); }

  if (!f) {
    if (sub) sub.textContent = "Waiting for saved windows (" + WH2.rows.length + "/8)";
    if (chip) { chip.textContent = "building"; chip.className = "chip a"; }
    box.innerHTML = '<div class="empty">No forecast yet. The forecaster needs about 8 saved windows with price paths before it can predict.</div>';
    return;
  }

  const last = f.candles[f.candles.length - 1];
  const dirUp = last.c >= f.anchor;
  const confPct = Math.round((f.confidence == null ? 0 : f.confidence) * 100);
  const drift = S.price && last ? (S.price - last.c) / last.c * 100 : null;
  const aiTag = f.aiBlend ? (" · AI " + f.aiBlend.mode + " " + Math.round((f.aiBlend.weight || 0) * 100) + "%") : "";
  if (sub) sub.textContent = (next ? "Next window " + fmtT(next.for) : "Current window") + " · " + (f.neighbors || 0) + " similar windows" + aiTag;
  if (chip) {
    chip.textContent = (dirUp ? "▲ UP " : "▼ DOWN ") + confPct + "%";
    chip.className = "chip " + (dirUp ? "g" : "r");
  }

  const dirHit = cal.n ? Math.round((cal.hit || 0) * 100) : "—";
  const pathErr = cal.n ? ((cal.mae || 0) * 100).toFixed(3) : "—";
  const totalWrong = cal.n ? cal.totalWrong : "—";
  const facts = [
    ["Forecast end", fmt$(last.c)],
    ["Live vs forecast", drift == null ? "—" : (drift >= 0 ? "+" : "") + drift.toFixed(3) + "%"],
    ["Direction accuracy", dirHit + "%" + (cal.n ? " · " + cal.n + " graded" + (cal.n < 20 ? " (small sample)" : "") : "")],
    ["Path error", pathErr + "%"],
    ["Wrong candles", curErrs ? wrong + " of " + curErrs.length : "—"],
    ["Graded windows", totalWrong === "—" ? "—" : graded],
    ["Last pred → actual end", cal.lastPredEnd != null ? fmt$(cal.lastPredEnd, 0) + " → " + (cal.lastActualEnd != null ? fmt$(cal.lastActualEnd, 0) : "—") : "—"],
    ["Avg end error", cal.endMae != null ? (cal.endMae * 100).toFixed(2) + "% · scale ×" + (cal.endScale || 1).toFixed(2) : "—"]
  ];
  let html = '<div class="tiles fc-tiles">' + facts.map(([k, v]) => '<div class="tile"><span>' + k + '</span><b>' + escapeHtml(v) + '</b></div>').join("") + '</div>';
  if (f.method) html += '<div class="tiny fc-note" style="margin-top:6px">' + escapeHtml(f.method) + '</div>';

  // --- Candle accuracy GUI: 15-candle status grid + detail list for the misses ---
  if (curErrs && curErrs.length) {
    const okCount = curErrs.filter((e, i) => Number.isFinite(e) && Math.abs(e) < wrongCandleTolerance(i)).length;
    const finCount = curErrs.filter((e) => Number.isFinite(e)).length;
    const pctOk = finCount ? Math.round(okCount / finCount * 100) : 0;
    html += '<div class="tsec">Candle accuracy · last graded ' + fmtT(latestGraded.for) + (cur && !cur.res ? ' · current pending' : '') + '</div>' +
      '<div class="fchd"><div class="fcgauge"><b>' + pctOk + '%</b><span>candles inside tolerance</span></div>' +
      '<div class="fccount"><span class="chip g">' + okCount + ' correct</span><span class="chip ' + (wrong ? "r" : "g") + '">' + wrong + ' wrong</span>' +
      (finCount < curErrs.length ? '<span class="chip">' + (curErrs.length - finCount) + ' pending</span>' : '') + '</div></div>' +
      '<div class="fcgrid">';
    curErrs.forEach((e, i) => {
      if (!Number.isFinite(e)) {
        html += '<div class="fccell fc-pend" title="Minute ' + (i + 1) + ' not graded yet"><span class="fcmn">M' + (i + 1) + '</span><b class="fcv">…</b><span class="fcl">pending</span></div>';
        return;
      }
      const tol = wrongCandleTolerance(i), bad = Math.abs(e) >= tol;
      const over = Math.max(Math.abs(e) - tol, 0);
      const fill = clamp(Math.abs(e) / Math.max(tol * 4, 1e-6) * 100, 4, 100);
      html += '<div class="fccell ' + (bad ? "fc-bad" : "fc-ok") + '" title="Minute ' + (i + 1) + ' · error ' + (e >= 0 ? "+" : "") + e.toFixed(3) + '% · tolerance ' + tol.toFixed(3) + '%">' +
        '<span class="fcmn">M' + (i + 1) + '</span>' +
        '<b class="fcv">' + (e >= 0 ? "+" : "") + e.toFixed(2) + '%</b>' +
        '<span class="fcl">' + (bad ? "wrong" : "ok") + '</span>' +
        '<div class="fcd"><i style="width:' + fill + '%"></i></div>' +
        (bad ? '<span class="fcby">by ' + over.toFixed(2) + '%</span>' : '') + '</div>';
    });
    html += '</div>';
    const misses = curErrs.map((e, i) => ({e, i})).filter(({e, i}) => Number.isFinite(e) && Math.abs(e) >= wrongCandleTolerance(i))
      .sort((a, b) => Math.abs(b.e) - Math.abs(a.e));
    if (misses.length) {
      html += '<div class="tsec">Biggest misses</div><div class="fcmiss">' + misses.slice(0, 5).map(({e, i}) =>
        '<div class="fcmrow"><span class="chip r">M' + (i + 1) + '</span><span class="fcmn">off by <b>' + Math.abs(e).toFixed(2) + '%</b></span>' +
        '<span class="fcmt">tolerance ' + wrongCandleTolerance(i).toFixed(3) + '%</span><span class="fcmv ' + (e > 0 ? "up" : "dn") + '">forecast was ' + (e > 0 ? "too high" : "too low") + '</span></div>').join("") + '</div>';
    } else {
      html += '<div class="fc-allok"><span class="chip g">every graded candle inside tolerance</span></div>';
    }
  } else {
    html += '<div class="tsec">Candle accuracy</div><div class="empty">' + (graded ? graded + ' graded forecasts saved, but none include per-candle errors yet. New graded windows will populate this grid.' : 'No graded forecast yet. Wrong-candle learning starts after the first forecast closes (15 min).') + '</div>';
  }

  // --- Learned corrections strip ---
  if (cal.n) {
    const fixes = Array.isArray(cal.perCandle) && cal.perCandle.length
      ? cal.perCandle.map((v, i) => {
          const fix = v == null ? 0 : v * 100;
          const dir = fix >= 0 ? "+" : "";
          const cls = Math.abs(fix) < 0.05 ? "fc-n" : (fix > 0 ? "fc-p" : "fc-m");
          return '<div class="fcf ' + cls + '"><span class="fcm">M' + (i + 1) + '</span><b class="fcv">' + dir + fix.toFixed(2) + '%</b></div>';
        }).join("")
      : "—";
    html += '<div class="tsec">Learned per-minute corrections (% · from ' + cal.n + ' graded)</div><div class="fcfx">' + fixes + '</div>' +
      '<div class="tiny fc-note">Direction ' + dirHit + '% · path error ' + pathErr + '% · ' + totalWrong + ' wrong candles total · recency-weighted over the last ' + Math.min(cal.n, 30) + ' graded windows.</div>';
  } else {
    html += '<div class="tsec">Learned corrections</div><div class="empty">Wrong-candle learning starts after the first forecast grades (15 min).</div>';
  }

  // --- 15-candle forecast path strip ---
  html += '<div class="tsec">Forecast path · 15 candles</div><div class="fcpath">';
  f.candles.forEach((c, i) => {
    const chg = i === 0 ? 0 : (c.c - f.candles[i - 1].c) / f.candles[i - 1].c * 100;
    const cls = i === 0 ? "fc-anchor" : (chg >= 0 ? "fc-up" : "fc-dn");
    html += '<div class="fcc ' + cls + '"><div class="fcmn">M' + (i + 1) + '</div>' +
      '<div class="fcp">' + fmt$(c.c) + '</div>' +
      '<div class="fcchg ' + (chg >= 0 ? "g" : "r") + '">' + (chg >= 0 ? "+" : "") + chg.toFixed(2) + '%</div></div>';
  });
  html += '</div><div class="tiny fc-note">M1 = anchor (live price) · M15 = forecast window end · color = per-candle move direction · anchor is not graded.</div>';
  if (FC_COMPARE) {
    const curPath = scoreToPath(f);
    const prevPath = latestGraded ? scoreToPath(latestGraded) : null;
    const prevActual = latestGraded ? pathOf(latestGraded.for) : null;
    html += '<div class="tsec">Compare · current forecast vs graded ' + (latestGraded ? fmtT(latestGraded.for) : "—") + '</div>';
    if (prevPath && prevPath.some((v) => v != null)) {
      html += '<div class="fcpath">';
      for (let i = 0; i < 16; i++) {
        const a = curPath[i], b = prevPath[i], c = prevActual ? prevActual[i] : null;
        const dlt = (a != null && b != null && b !== 0) ? (a - b) / Math.abs(b) * 100 : null;
        html += '<div class="fcc"><div class="fcmn">M' + (i + 1) + '</div>' +
          '<div class="fcp">' + (a != null ? fmt$(a) : "—") + '</div>' +
          '<div class="fcp" style="color:var(--mut2)">' + (b != null ? fmt$(b) : "—") + '</div>' +
          (prevActual ? '<div class="fcp" style="color:var(--accent)">' + (c != null ? fmt$(c) : "—") + '</div>' : '') +
          '<div class="fcchg ' + (dlt == null ? "" : dlt >= 0 ? "g" : "r") + '">' + (dlt == null ? "—" : (dlt >= 0 ? "+" : "") + dlt.toFixed(2) + '%') + '</div></div>';
      }
      html += '</div><div class="tiny fc-note">Top = current forecast · middle (muted) = graded forecast\'s prediction · ' +
        (prevActual ? 'blue = graded window\'s actual close · ' : '') +
        '% = current forecast vs graded prediction.</div>';
    } else {
      html += '<div class="empty">Comparison needs a graded forecast with a saved path.</div>';
    }
  }
  box.innerHTML = html;
}

// ---------- auto trader + calibration ----------
function outc(q) { return q.status === "won" ? 1 : q.status === "lost" ? 0 : (q.out === 1 || q.out === 0) ? q.out : null; }
function calib() {
  const xs = A.pos.filter((q) => q.auto && q.pw != null && outc(q) != null && q.t >= (ST.memFrom || 0)).slice(-100), n = xs.length;
  if (!n) return {n: 0, pred: null, act: null, k: 1};
  const pred = avg(xs.map((q) => q.pw)), act = avg(xs.map(outc));
  return {n, pred, act, k: ST.useCalib !== false && n >= 20 ? clamp(act / pred, 0.8, 1.1) : 1};
}
let autoStopWindow = null;
function autoTrend(side) {
  const look = Math.max(1, +ST.autoTrendMin || 3) * 60, t0 = nowS() - look, old = S.ticks.find(([t]) => t >= t0 - 5);
  if (!old || S.price == null || old[0] > t0 + 60) return null;
  const mv = Math.log(S.price / old[1]), need = 0.5 * SIG() * Math.sqrt(look);
  return side === "UP" ? mv >= need : -mv >= need;
}
function sideGuard(side, m) {
  if (!ST.autoGuard || S.price == null || S.strike == null) return false;
  const z = Math.log(S.price / S.strike) / (SIG() * Math.sqrt(Math.max(m.left, 2))), t = Math.max(0, +ST.autoGuardZ || 0);
  return side === "UP" ? z <= -t : z >= t;
}
// ---------- single source of truth for the best bet ----------
// Returns { side, ask, calibratedWinProb, feeCents, edgeAfterFees, breakEvenPct, verdict,
//           leanDir, modelLean, plan, topEv }. Called by Teller, Coach, Call Maker headline,
//           Auto Trader and AI Advisor so they can never disagree about what to do.
function bestBet(m) {
  if (!m || !CALLS || CALLS.close !== S.close || !CALLS.rs) return null;
  const stake = parseFloat($("#stake").value) || 10;
  const feeOn = $("#fee").checked;
  const fee = (c) => feeOn ? feeCents(c) : 0;
  const cal = calib();
  const cands = CALLS.rs.map((r) => {
    const side = r.side, up = side === "UP";
    const pw = r.a.pw;                    // model win prob (fraction) for this side
    const leanDir = m.p >= 0.5 ? "UP" : "DOWN";
    const modelLean = up ? m.p : (1 - m.p);
    const calWin = ST.useCalib !== false ? pw * cal.k : pw;   // calibrated win prob
    const be = r.od.be;                   // break-even percent of cost
    const edgeCents = calWin * 100 - r.c - fee(r.c);   // cents per contract after fees
    return {side, c: r.c, pw, calWin, edge: edgeCents / 100, breakEvenPct: be, leanDir, modelLean, plan: r.pl, r};
  });
  cands.sort((x, y) => y.edge - x.edge);
  const b = cands[0];
  const minEdge = +ST.minEdge || 3;
  const verdict = b.edge * 100 >= minEdge ? "GO" : "WAIT";
  return {side: b.side, ask: b.c, calibratedWinProb: b.calWin, feeCents: fee(b.c),
          edgeAfterFees: b.edge, breakEvenPct: b.breakEvenPct, verdict,
          leanDir: b.leanDir, modelLean: b.modelLean, plan: b.plan, topEv: Math.max(b.r.a.evH, b.r.a.evS)};
}

// ---------- Auto Trader x AI gate (v49) ----------
// Pure decision: mode x fresh AI call x accuracy gate. AI can only ever
// block or allow an entry the model/caps already approved; it never creates
// a trade, raises a stake, or overrides min edge / caps / kill switch.
function autoAiDecision(inp) {
  const mode = ["confirm", "veto", "required"].includes(inp.mode) ? inp.mode : "off";
  if (mode === "off") return {allow: true, state: "off", reason: "AI gate off"};
  if (inp.accGateOn && inp.recentN >= Math.max(1, inp.accN || 5) && inp.recentAcc != null &&
      inp.recentAcc * 100 < (inp.accMin != null ? inp.accMin : 45)) {
    return {allow: true, state: "paused",
      reason: "AI paused: " + Math.round(inp.recentAcc * 100) + "% last " + inp.recentN + " graded calls"};
  }
  const call = ["UP", "DOWN", "WAIT"].includes(inp.aiCall) ? inp.aiCall : null;
  if (!inp.fresh || !call) {
    const state = inp.aiErr ? "no-ai" : (call ? "stale" : "no-ai");
    if (mode === "veto") return {allow: true, state, reason: "no fresh AI — veto mode trades on the model"};
    return {allow: false, state, reason: (mode === "required" ? "AI required" : "AI confirm") +
      ": waiting for a fresh AI call this window" + (inp.aiErr ? " (last AI error)" : "")};
  }
  const conf = Math.round(inp.aiConf || 0);
  if (call === "WAIT") {
    if (mode === "veto") return {allow: true, state: "ai-wait", reason: "AI says WAIT " + conf + "% — not a veto"};
    return {allow: false, state: "ai-wait", reason: "AI says WAIT (" + conf + "%)"};
  }
  if (call === inp.side) return {allow: true, state: "agreed", reason: "AI agrees " + call + " " + conf + "%"};
  // Fresh AI disagrees with the model's side.
  if (mode === "veto" && conf < (inp.confThresh != null ? inp.confThresh : 60))
    return {allow: true, state: "weak-disagree", reason: "AI leans " + call + " " + conf + "% — under your " + (inp.confThresh != null ? inp.confThresh : 60) + "% veto threshold"};
  return {allow: false, state: "vetoed", reason: "AI veto: calls " + call + " " + conf + "% against " + inp.side};
}
var autoLastDecision = null;
const AUTO_DEC_KEY = "btc15_auto_decisions_v1";
function autoDecisionLog(entry) {
  try {
    const rows = JSON.parse(localStorage.getItem(AUTO_DEC_KEY) || "[]");
    const last = rows[rows.length - 1];
    if (last && last.window === entry.window && last.side === entry.side &&
        last.state === entry.state && last.allow === entry.allow) return;
    rows.push(entry);
    localStorage.setItem(AUTO_DEC_KEY, JSON.stringify(rows.slice(-100)));
  } catch (e) {}
}
function autoAiGate(side, now) {
  const mode = ST.autoAiMode || "off";
  let fresh = false, call = null, conf = null;
  try {
    if (typeof AI !== "undefined" && AI.last && AI.last.close === S.close && now - AI.last.at <= 900) {
      fresh = true; call = AI.last.call; conf = AI.last.confidence;
    } else if (typeof AI !== "undefined" && AI.last) { call = AI.last.call; conf = AI.last.confidence; }
  } catch (e) {}
  const st = aiMemStats();
  const d = autoAiDecision({mode, side, aiCall: call, aiConf: conf, fresh,
    aiErr: (typeof AI !== "undefined" && AI.err) ? AI.err : "",
    confThresh: clamp(+ST.autoAiConf || 60, 0, 100),
    accGateOn: ST.autoAiAccGate !== false, accMin: clamp(+ST.autoAiAccMin != null ? +ST.autoAiAccMin : 45, 0, 100),
    accN: clamp(parseInt(ST.autoAiAccN, 10) || 5, 1, 50),
    recentAcc: st.recentAcc, recentN: st.recentN});
  d.mode = mode; d.aiCall = fresh ? call : null; d.aiConf = fresh ? conf : null; d.side = side;
  autoLastDecision = Object.assign({at: Math.round(now), window: S.close}, d);
  if (mode !== "off") autoDecisionLog(autoLastDecision);
  return d;
}
function autoAiStatusText() {
  const mode = ST.autoAiMode || "off";
  if (mode === "off") return "AI gate off";
  const st = aiMemStats();
  if (ST.autoAiAccGate !== false && st.recentN >= Math.max(1, parseInt(ST.autoAiAccN, 10) || 5) &&
      st.recentAcc != null && st.recentAcc * 100 < (+ST.autoAiAccMin != null ? +ST.autoAiAccMin : 45))
    return "AI paused: " + Math.round(st.recentAcc * 100) + "% last " + st.recentN;
  let freshTxt = "no fresh AI this window";
  try {
    if (typeof AI !== "undefined" && AI.busy) freshTxt = "AI thinking…";
    else if (typeof AI !== "undefined" && AI.last && AI.last.close === S.close)
      freshTxt = "AI " + AI.last.call + " " + AI.last.confidence + "% · " + agoT(nowS() - AI.last.at);
    else if (typeof AI !== "undefined" && AI.err) freshTxt = "AI error — no signal";
  } catch (e) {}
  const acc = st.recentN ? " · AI " + st.recentRight + "/" + st.recentN + " right" : "";
  return "AI " + mode + " · " + freshTxt + acc;
}
function syncAutoSettingsUI() {
  const set = (id, v) => { const el = $(id); if (el) el.value = v; };
  const chk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  set("#s_edge", ST.minEdge); set("#s_amax", ST.autoMax); set("#s_aminpw", ST.autoMinPw);
  set("#s_astake", ST.autoStakePct); set("#s_maxOpen", ST.maxOpenPos); set("#s_amode", ST.autoMode);
  set("#s_autoTiming", ST.autoTiming || "balanced"); set("#s_autoMinLeftGuard", ST.autoMinLeftGuard != null ? ST.autoMinLeftGuard : 45);
  set("#s_autoAiMode", ST.autoAiMode || "off"); set("#s_autoAiConf", ST.autoAiConf);
  chk("#s_autoAiAccGate", ST.autoAiAccGate !== false);
  set("#s_autoAiAccMin", ST.autoAiAccMin); set("#s_autoAiAccN", ST.autoAiAccN);
  syncAutoUI();
}
var autoWhy = "", autoGoSince = 0, autoFreePick = {close: null, side: null};
function autoTrade(m, now) {
  // Fail closed: stale/offline quotes must never trigger simulated entries.
  if (!ST.auto || !TELL || TELL.close !== S.close || now - S.lastTickAt > 8) return;
  if (kalshiRequired() && !kFresh(now)) return; // optional/off: Coinbase/model prices are enough
  // Run AI prediction if enabled and not already querying
  if (PROF.aiOn && PROF.aiEndpoint && !AI.busy && S.close != null) {
    try { maybeAutoAskAI(now); } catch (_) {}
  }
  const mode = ST.autoMode || "signal";
  for (const q of A.pos) {
    if (q.status !== "open" || !q.auto || q.close !== S.close) continue;
    const bid = markC(q, m); if (bid == null) continue;
    q.peak = Math.max(q.peak != null ? q.peak : q.c, bid);
    let why = null;
    if (+ST.autoSL > 0 && bid <= q.c - ST.autoSL) why = "stop";
    else if (+ST.autoTrail > 0 && q.peak > q.c && bid <= q.peak - Math.max(1, ST.autoTrail - (+ST.autoTrailSteps > 0 ? Math.min(+ST.autoTrailSteps, Math.floor((q.peak - q.c) / 2)) : 0))) why = "trail";
    else if (+ST.autoRev > 0 && S.price != null && q.btc != null && (q.side === "UP" ? S.price <= q.btc - ST.autoRev : S.price >= q.btc + ST.autoRev)) why = "reversal";
    else if (autoHoldQ(q)) { if (+ST.autoTP > 0 && bid >= q.c + ST.autoTP) why = "goal"; }
    else if (q.amode === "scalp" || q.plan !== "HOLD") { if (q.goal != null && exitPriceFor(q, bid) >= q.goal) why = "goal"; }
    else if (TELL.exits[q.id] === "SELL") why = "signal";
    if (why && !q.live) { q.exitWhy = why; if (why === "stop" || why === "trail" || why === "reversal") { if (ST.autoStopWait) autoStopWindow = S.close; } sell(q.id); }
  }
  if (checkRiskGuardrail()) return;
  if (autoLastWindow !== S.close) { autoLastWindow = S.close; autoLastEntry = 0; autoGoSince = 0; AUTO_TAPE.UP.length = 0; AUTO_TAPE.DOWN.length = 0; }
  if (autoStopWindow === S.close) return;
  const late = mode === "late", free = mode === "free";
  // keep both sides' ask history running so the dip filter always has real data
  for (const sd of ["UP", "DOWN"]) { const a0 = askC(sd, m); if (a0 != null) { const tp = AUTO_TAPE[sd]; tp.push({t: now, c: a0}); while (tp.length && now - tp[0].t > 90) tp.shift(); } }
  autoWhy = "";
  if (TELL.closing) { autoWhy = "window closing — next evaluation at window open"; return; }
  const BBT = bestBet(m);
  if (!free && (!BBT || BBT.verdict !== "GO")) { autoGoSince = 0; autoWhy = BBT ? "best edge " + (BBT.edgeAfterFees * 100).toFixed(1) + "¢ is under your " + ST.minEdge + "¢ minimum" : "waiting for prices"; return; }
  if (!free && !autoGoSince) autoGoSince = now;
  let timing = {allow: true, probe: false, stakeFrac: 1, why: ""};
  if (!free) {
    timing = lpEntryTiming({timing: ST.autoTiming || "balanced", left: m.left,
      edgeC: BBT.edgeAfterFees * 100, minEdge: +ST.minEdge || 3,
      pwPct: BBT.calibratedWinProb * 100,
      count: A.pos.filter(q => q.auto && q.close === S.close).length,
      goForS: autoGoSince ? now - autoGoSince : 0,
      minLeftGuard: Math.max(+ST.autoMinLeft || 45, +ST.autoMinLeftGuard || 45)});
    if (!timing.allow) { autoWhy = timing.why; return; }
  } else if (m.left < Math.max(10, +ST.autoMinLeft || 45)) return;
  if (late && m.left > Math.max(30, +ST.autoLateSec || 150)) { autoWhy = "late entry opens with " + Math.round(+ST.autoLateSec || 150) + "s left"; return; }
  if (free && 900 - m.left < (+ST.freeDelay || 0)) { autoWhy = "free-fire starts " + Math.round(+ST.freeDelay || 0) + "s into the window"; return; }
  const pick = free ? (ST.freeSide === "best" && BBT ? BBT.side : ST.freeSide === "random" ? (Math.random() < 0.5 ? "UP" : "DOWN") : (m.p >= 0.5 ? "UP" : "DOWN")) : BBT.side;
  if (free && autoFreePick.close !== S.close) autoFreePick = {close: S.close, side: pick};
  const side = free ? autoFreePick.side : pick, ask = askC(side, m);
  if (ask == null) { autoWhy = "waiting for a " + side + " price"; return; }
  // AI gate runs only after model edge/filters approved this side; it can
  // block or allow, never create/override. Caps/cooldown/stake checks below
  // still apply after an AI allow.
  const aiGate = autoAiGate(side, now);
  if (!aiGate.allow) { autoWhy = aiGate.reason; return; }
  const tape = AUTO_TAPE[side], recentHigh = tape.length ? Math.max(...tape.map(x => x.c)) : ask, dip = recentHigh - ask;
  if (!free) {
    const dipNeeded = Math.max(0, +ST.autoDip || 0);
    if (!((ST.autoTiming === "early") || late || dipNeeded === 0 || dip >= dipNeeded || now - autoGoSince >= (+ST.autoDipWait || 45))) { autoWhy = "GO " + side + " · waiting for a " + dipNeeded + "¢ dip (now " + dip.toFixed(0) + "¢)"; return; }
    if (sideGuard(side, m)) { autoWhy = "GO " + side + " blocked: BTC is clearly on the other side of the strike"; return; }
    if (ST.autoMomBlock) { const mo = momentum(); if (mo && ((side === "DOWN" && mo.tag === "PUMP") || (side === "UP" && mo.tag === "DUMP"))) { autoWhy = "GO " + side + " blocked by " + mo.tag.toLowerCase() + " filter"; return; } }
    if (mode === "trend" && autoTrend(side) !== true) { autoWhy = "GO " + side + " · waiting for BTC trend to agree"; return; }
    if (late && BBT.calibratedWinProb * 100 < (+ST.autoLateProb || 80)) { autoWhy = "win chance under your late-entry minimum"; return; }
    if ((+ST.autoMinPw || 0) > 0 && BBT.calibratedWinProb * 100 < ST.autoMinPw) { autoWhy = "win chance under your " + ST.autoMinPw + "% minimum"; return; }
  }
  const count = A.pos.filter(q => q.auto && q.close === S.close).length;
  if (count >= clamp(parseInt(ST.autoMax, 10) || 4, 1, 12)) { autoWhy = "max bets for this window reached"; return; }
  if (ST.tradeCooldownOn !== false && now - autoLastEntry < Math.max(0, +ST.autoCooldown || 0)) { autoWhy = "cooldown between bets"; return; }
  const qtA = quoteFor(side, m, now);
  const chkA = lpFillCheck({realistic: realisticOn(), quote: qtA, left: m.left, auto: true});
  if (!chkA.ok) { autoWhy = chkA.reason; return; }
  const stake = (+ST.autoStakePct > 0 ? Math.max(1, A.balance * ST.autoStakePct / 100) : (parseFloat($("#stake").value) || 10)) * (timing.stakeFrac || 1);
  const effAsk = effAskC(side, m, now);
  const n = Math.floor(stake / (effAsk / 100) + 1e-9), cost = n * effAsk / 100;
  const fee = feeFor(n, effAsk);
  if (n < 1 || cost + fee > A.balance + 1e-9) { autoWhy = "not enough paper balance for this stake"; return; }
  const windowExposure = A.pos.filter(q => q.auto && q.close === S.close && q.status === "open").reduce((s, q) => s + (q.cost || 0) + (q.fee || 0), 0);
  if (windowExposure + cost + fee > Math.min(A.balance, Math.max(1.5, A.balance * 0.08))) { autoWhy = "per-window exposure cap (8% of balance)"; return; }
  autoLastEntry = now;
  const pwRaw = side === "UP" ? m.p : 1 - m.p;
  bet(side, {auto: true, pw: pwRaw, pa: TELL.patDir === side ? "agree" : "neutral", plan: mode === "scalp" ? "SCALP" : mode === "signal" && BBT ? BBT.plan : "HOLD", amode: mode, dip, recentHigh, autoReason: (free ? "free-fire" : "edge " + (BBT.edgeAfterFees * 100).toFixed(1) + "¢ ≥ " + ST.minEdge + "¢") + " · " + aiGate.reason, aiState: aiGate.state, aiCall: aiGate.aiCall, aiConf: aiGate.aiConf, stakeFrac: timing.stakeFrac || 1, probe: !!timing.probe, timingWhy: timing.why});
}
function syncAutoUI() {
  const t = $("#autoOn"); if (t && t.checked !== !!ST.auto) t.checked = !!ST.auto;
  const d = $("#stAtDot"), x = $("#stAtTxt");
  if (d) d.className = "st-dot " + (ST.auto ? "ok" : "");
  if (x) x.textContent = ST.auto ? "Active" : "Off";
}

// On-module Auto Trader controls: one delegated handler (module re-renders
// every few seconds). Writes the same ST keys Settings uses, then syncs both.
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-auto-act]");
  if (!b) return;
  const act = b.dataset.autoAct, val = b.dataset.autoVal;
  const done = (msg) => { saveST(); syncAutoSettingsUI(); lastAn = 0; lastTell = 0; try { renderAuto(nowS()); } catch (err) { logErr("auto-card", err); } if (msg) toast(msg); };
  if (act === "mode") {
    if (val === "off") { ST.auto = false; autoJournalWrite("turned off by you"); done("Auto trader OFF"); }
    else if (val === "free") {
      if (ST.autoMode !== "free" && !confirm("Paper free-fire bets every window with no entry conditions (caps still apply). Turn it on?")) return;
      ST.auto = true; ST.autoMode = "free"; autoJournalWrite("turned on by you"); done("Auto trader ON · paper free-fire");
    } else { ST.auto = true; ST.autoMode = "signal"; autoJournalWrite("turned on by you"); done("Auto trader ON · signal picks"); }
  } else if (act === "timing") {
    ST.autoTiming = ["early", "balanced", "late"].includes(val) ? val : "balanced";
    done("Entry timing: " + ST.autoTiming);
  } else if (act === "aimode") {
    ST.autoAiMode = val;
    done(val === "off" ? "AI gate off" : "AI gate: " + val + (PROF.aiOn && PROF.aiEndpoint ? "" : " (AI not configured yet — confirm/required will wait)"));
  } else if (act === "preset") {
    const p = PRESETS[val]; if (!p) return;
    Object.assign(ST, p); done(val[0].toUpperCase() + val.slice(1) + " preset applied");
  } else if (act === "step") {
    const [key, dirS] = val.split(":"), dir = parseInt(dirS, 10) || 0;
    if (key === "edge") ST.minEdge = clamp(Math.round(((+ST.minEdge || 3) + dir * 0.5) * 2) / 2, 0.5, 15);
    else if (key === "win") ST.autoMinPw = clamp((+ST.autoMinPw || 0) + dir * 1, 0, 95);
    else if (key === "maxwin") ST.autoMax = clamp((parseInt(ST.autoMax, 10) || 6) + dir, 1, 12);
    else if (key === "maxopen") { ST.maxOpenPos = clamp((parseInt(ST.maxOpenPos, 10) || 0) + dir, 0, 20); if (ST.maxOpenPos > 0) ST.activeTradeLimitOn = true; }
    else if (key === "aiconf") ST.autoAiConf = clamp((+ST.autoAiConf != null ? +ST.autoAiConf : 60) + dir * 5, 0, 100);
    else if (key === "stake") {
      if (+ST.autoStakePct > 0) ST.autoStakePct = clamp(Math.round((+ST.autoStakePct + dir * 0.5) * 2) / 2, 0.5, 50);
      else {
        ST.stakeUsd = clamp((parseFloat(($("#stake") || {}).value) || ST.stakeUsd || 10) + dir * 1, 1, 10000);
        if ($("#stake")) { $("#stake").value = ST.stakeUsd; $("#stake").dispatchEvent(new Event("input")); }
      }
    }
    done();
  }
});
/* On-module Auto Trader controls (v49, moved v50: v49 mistakenly rendered
   these inside renderWhales, so they never appeared on the Auto Trader
   module). quick = mode + AI gate, always visible even when the module
   is collapsed; more = steppers/presets/status inside the expanded body. */
function autoControlsHtml(au) {
// --- on-module controls (v49): same ST keys as Settings, kept in sync ---
const segBtn = (act, val, label, on) => '<button type="button" class="at-seg-b' + (on ? " on" : "") + '" data-auto-act="' + act + '" data-auto-val="' + val + '" aria-pressed="' + !!on + '">' + label + '</button>';
const modeSeg = '<div class="at-seg" role="group" aria-label="Auto trader mode">' +
  segBtn("mode", "off", "Off", !ST.auto) +
  segBtn("mode", "signal", "Signal picks", ST.auto && ST.autoMode !== "free") +
  segBtn("mode", "free", "Free-fire", ST.auto && ST.autoMode === "free") + '</div>';
const aiSeg = '<div class="at-row"><span class="at-lbl">AI gate</span><div class="at-seg at-seg4" role="group" aria-label="AI gate mode">' +
  segBtn("aimode", "off", "Off", (ST.autoAiMode || "off") === "off") +
  segBtn("aimode", "confirm", "Confirm", ST.autoAiMode === "confirm") +
  segBtn("aimode", "veto", "Veto", ST.autoAiMode === "veto") +
  segBtn("aimode", "required", "Required", ST.autoAiMode === "required") + '</div></div>';
const stepRow = (key, label, val) => '<div class="at-step"><span>' + label + '</span><div class="at-step-c">' +
  '<button type="button" data-auto-act="step" data-auto-val="' + key + ':-1" aria-label="Decrease ' + label + '">−</button><b>' + val + '</b>' +
  '<button type="button" data-auto-act="step" data-auto-val="' + key + ':1" aria-label="Increase ' + label + '">+</button></div></div>';
const stakeVal = +ST.autoStakePct > 0 ? (+ST.autoStakePct) + "% bal" : "$" + (parseFloat(($("#stake") || {}).value) || ST.stakeUsd || 10);
const steps = '<div class="at-steps">' +
  stepRow("edge", "Min edge", (+ST.minEdge || 3) + "¢") +
  stepRow("win", "Min win", (+ST.autoMinPw > 0 ? ST.autoMinPw + "%" : "off")) +
  stepRow("stake", "Stake", stakeVal) +
  stepRow("maxwin", "Max/window", ST.autoMax) +
  stepRow("maxopen", "Max open", (+ST.maxOpenPos > 0 ? ST.maxOpenPos : "∞")) +
  stepRow("aiconf", "AI veto ≥", (ST.autoAiConf != null ? ST.autoAiConf : 60) + "%") + '</div>';
const timingSeg = '<div class="at-row"><span class="at-lbl">Entry timing</span><div class="at-seg at-seg4" role="group" aria-label="Entry timing">' +
  segBtn("timing", "early", "Early", ST.autoTiming === "early") +
  segBtn("timing", "balanced", "Balanced", (ST.autoTiming || "balanced") === "balanced") +
  segBtn("timing", "late", "Late", ST.autoTiming === "late") + '</div></div>' +
  '<div class="tiny">Early probes 40% stake in first 6m only on bigger edge, adds if it persists. Backtest: earlier alone was not more profitable — edge vs quote pays.</div>';
const presetChips = '<div class="at-presets"><span class="at-lbl">Preset</span>' +
  ["conservative", "balanced", "aggressive"].map(p => '<button type="button" class="at-chip" data-auto-act="preset" data-auto-val="' + p + '">' + p[0].toUpperCase() + p.slice(1) + '</button>').join("") + '</div>';
const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
const todayAuto = au.filter(q => (q.t || 0) >= dayStart.getTime() / 1000);
const todayAutoPnl = au.filter(q => q.status !== "open" && q.status !== "void" && q.pnl != null && (q.close || q.t) >= dayStart.getTime() / 1000).reduce((s, q) => s + q.pnl, 0);
const mirrorTxt = ST.kDemo ? "Mirror ON (real money)" : "Mirror off (paper)";
let killTxt = "kill switch not checked";
try { if (window.__lpKillCache) killTxt = window.__lpKillCache.killed ? "kill switch ON — live orders blocked" : "kill switch off (checked)"; } catch (e) {}
const lossTxt = ST.dailyLossOn ? "daily loss limit $" + ST.dailyLossLimit + " · today " + sgn$(todayRealizedPnl()) : "daily loss limit off";
const statusLines = '<div class="at-status">' + escapeHtml(autoAiStatusText()) + '<br>' +
  "Timing: " + (ST.autoTiming || "balanced") + " · min-time guard " + Math.max(+ST.autoMinLeft || 45, +ST.autoMinLeftGuard || 45) + "s" +
  (ST.auto && autoWhy ? " · waiting: " + escapeHtml(autoWhy) : "") + '<br>' +
  "Today auto: " + todayAuto.length + " trade" + (todayAuto.length === 1 ? "" : "s") + " · " + sgn$(todayAutoPnl) + " · " + lossTxt + '<br>' +
  mirrorTxt + " · " + killTxt +
  (autoLastDecision ? '<br>Last decision: ' + escapeHtml(autoLastDecision.reason) : "") + '</div>';
  return {
    quick: '<div class="at-quick-lbl">Auto Trader settings</div>' + modeSeg + aiSeg,
    more: timingSeg + steps + presetChips + statusLines
  };
}
function renderAuto(now) {
  syncAutoUI();
  const box = $("#auto"), au = A.pos.filter((q) => q.auto), fin = au.filter((q) => q.status !== "open" && q.status !== "void"), open = au.filter((q) => q.status === "open").length;
  const C = calib(), pnl = fin.reduce((a, q) => a + (q.pnl || 0), 0), rec = fin.filter((q) => q.pnl != null);
  const w = rec.filter((q) => q.pnl > 0).length, l = rec.filter((q) => q.pnl < 0).length, flat = rec.length - w - l;
  let autoSub;
  if (!ST.auto) autoSub = "Off · turn on to paper-trade the signals";
  else if (open) autoSub = open + " auto bet" + (open === 1 ? "" : "s") + " open";
  else {
    const risk = checkRiskGuardrail(), mm = model(now);
    if (risk) autoSub = "On · paused: " + risk;
    else if (kalshiRequired() && !kFresh(now)) autoSub = "On · waiting for required Kalshi feed";
    else if (!mm || !TELL || TELL.close !== S.close) autoSub = "On · waiting for live signals";
    else if (mm.left < Math.max(10, +ST.autoMinLeft || 45)) autoSub = "On · waiting for the next window";
    else if (ST.tradeCooldownOn !== false && autoLastWindow === S.close && now - autoLastEntry < Math.max(0, +ST.autoCooldown || 0)) autoSub = "On · auto cooldown active (" + Math.max(0, Math.ceil(Math.max(0, +ST.autoCooldown || 0) - (now - autoLastEntry))) + "s left)";
    else if (autoWhy) autoSub = "On · " + autoWhy;
    else if (TELL.b && TELL.b.v === "GO") autoSub = "On · GO signal — checking entry conditions";
    else autoSub = "On · watching for a GO signal";
  }
  if (ST.auto) autoSub += " · " + ({signal: "signal pick", scalp: "scalp", hold: "hold to close", trend: "trend follow", late: "late entry", free: "paper free-fire"}[ST.autoMode || "signal"] || "");
  $("#autoSub").textContent = autoSub;
  const ctl = autoControlsHtml(au);
  const quickEl = $("#autoQuick");
  if (quickEl && quickEl._html !== ctl.quick) { quickEl.innerHTML = ctl.quick; quickEl._html = ctl.quick; }
  const grp = (label, f) => {
    const xs = au.filter((q) => outc(q) != null && f(q)); if (!xs.length) return "";
    const wn = xs.filter((q) => outc(q) === 1).length, pl = xs.filter((q) => q.pnl != null).reduce((a, q) => a + q.pnl, 0);
    return '<div class="trow"><span class="chip">' + label + '</span><span>' + xs.length + ' graded · ' + Math.round(wn / xs.length * 100) + '% called right</span><span class="r ' + (pl >= 0 ? "win" : "lose") + '">' + sgn$(pl) + '</span></div>';
  };
  let html = ctl.more + '<div class="tiles">' +
    '<div class="tile"><span>Auto P&amp;L</span><b class="' + (pnl >= 0 ? "win" : "lose") + '">' + sgn$(pnl) + '</b></div>' +
    '<div class="tile"><span>Record</span><b>' + w + 'W–' + l + 'L' + (flat ? ' · ' + flat + ' flat' : '') + '</b></div>' +
    '<div class="tile"><span>Predicted → actual</span><b>' + (C.n ? Math.round(C.pred * 100) + "% → " + Math.round(C.act * 100) + "%" : "—") + '</b></div>' +
    '<div class="tile"><span>Calibration</span><b>' + (C.n >= 20 ? "×" + C.k.toFixed(2) : "learning " + C.n + "/20") + '</b></div></div>';
  const rows = grp("▲ UP", (q) => q.side === "UP") + grp("▼ DOWN", (q) => q.side === "DOWN") + grp("Patterns agreed", (q) => q.pa === "agree") + grp("Patterns neutral", (q) => q.pa === "neutral") + grp("Hold plan", (q) => q.plan === "HOLD") + grp("Scalp plan", (q) => q.plan === "SCALP") + grp("Mode: hold", (q) => q.amode === "hold") + grp("Mode: trend", (q) => q.amode === "trend") + grp("Mode: late", (q) => q.amode === "late") + grp("Stop rule hit", (q) => ["stop", "trail", "reversal"].includes(q.exitWhy));
  if (rows) html += '<div class="tsec">What is working</div><div>' + rows + '</div>';
  if (ST.autoTape !== false && au.length) html += '<div class="tsec">Auto tape</div><div>' + au.slice(-6).reverse().map((q) => '<div class="trow"><span class="chip ' + (q.side === "UP" ? "g" : "r") + '">' + q.side + '</span><span>' + q.n + ' @ ' + q.c + '¢ · ' + q.status + (q.exitWhy ? " (" + q.exitWhy + ")" : "") + (q.autoReason ? '<br><small>' + escapeHtml(q.autoReason) + '</small>' : "") + '</span><span class="r ' + (q.pnl == null ? "" : q.pnl >= 0 ? "win" : "lose") + '">' + (q.pnl == null ? "open" : sgn$(q.pnl)) + '</span></div>').join("") + '</div>';
  html += '<div class="tiny" style="margin-top:10px">Runs only while this page is open.</div>';
  box.innerHTML = html;
}

// ---------- pattern scoreboard ----------
const PB_KEY = "btc15_pboard_v1";
const PB = (() => { try { const j = JSON.parse(localStorage.getItem(PB_KEY)); if (j && j.stats && Array.isArray(j.pend) && j.seen) return j; } catch (e) {} return {stats: {}, pend: [], seen: {}}; })();
const savePB = () => { try { localStorage.setItem(PB_KEY, JSON.stringify(PB)); } catch (e) {} };
function wilson(h, n) {
  if (!n) return 0;
  const z = 1.28, p = h / n, d = 1 + z * z / n;
  return (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
}
function trackLive(R, now) {
  let ch = false;
  for (const r of R.rows) {
    if (!r.dir || PB.seen[r.id] === R.lastT) continue;
    PB.seen[r.id] = R.lastT; PB.pend.push({id: r.id, d: r.dir, t: R.lastT + 60, px: R.lastC, H: R.H}); ch = true;
  }
  const keep = [];
  for (const p of PB.pend) {
    const due = p.t + p.H * 60;
    if (now < due + 5) { keep.push(p); continue; }
    const c = S.candles.find((x) => x[0] === due - 60);
    if (!c) { if (now - due < 600) keep.push(p); continue; }
    ch = true;
    const mv = c[2] - p.px; if (mv === 0) continue;
    const st = PB.stats[p.id] || (PB.stats[p.id] = {w: 0, l: 0});
    if ((mv > 0) === (p.d > 0)) st.w++; else st.l++;
  }
  if (keep.length !== PB.pend.length) ch = true;
  PB.pend = keep.slice(-200);
  if (ch) savePB();
}
function renderBoard(now) {
  const box = $("#board"), R = runPatterns(now);
  if (!R) { $("#boardSub").textContent = candleWaitText(); const bc = $("#boardChip"); bc.textContent = "waiting"; bc.className = "chip a"; box.innerHTML = '<div class="empty">' + escapeHtml(candleWaitText()) + '</div>'; return; }
  trackLive(R, now);
  const ok = (r) => r.n >= ST.minN;
  const rows = R.rows.map((r) => { const lv = PB.stats[r.id] || {w: 0, l: 0}; return Object.assign({}, r, {lb: wilson(r.hits, r.n), lw: lv.w, ll: lv.l}); });
  rows.sort((a, b) => (ok(b) - ok(a)) || b.lb - a.lb || b.n - a.n);
  const top = rows.find((r) => r.dir && ok(r) && r.lb > 0.5);
  const tw = rows.reduce((s, r) => s + r.lw, 0), tl = rows.reduce((s, r) => s + r.ll, 0);
  $("#boardSub").textContent = "Next " + R.H + " min · ranked by safe win rate";
  const chip = $("#boardChip");
  chip.textContent = top ? (top.dir > 0 ? "▲ UP signal" : "▼ DOWN signal") : "no proven signal";
  chip.className = "chip " + (top ? (top.dir > 0 ? "g" : "r") : "");
  if (!rows.length) { box.innerHTML = '<div class="empty">All patterns are switched off. Turn some on in Settings.</div>'; return; }
  let html = '<div class="best"><span class="chip ' + (top ? (top.dir > 0 ? "g" : "r") : "a") + '">' + (top ? (top.dir > 0 ? "▲ UP" : "▼ DOWN") : "WAIT") + '</span><span>' +
    (top ? "<b>" + top.name + "</b> is the strongest proven pattern firing now. It was right " + (top.hit * 100).toFixed(0) + "% of " + top.n + " past times."
         : "<b>No proven pattern is firing right now.</b>") + '</span></div>' +
    '<div class="tiny" style="margin:0 2px 6px">Live record since tracking began: <b>' + tw + 'W–' + tl + 'L</b>' + (tw + tl ? " (" + Math.round(tw / (tw + tl) * 100) + "%)" : " · building up as signals fire") + '</div><div class="sbrd">';
  rows.forEach((r, i) => {
    const trusted = ok(r), hp = r.hit == null ? null : r.hit * 100;
    const tag = !trusted ? ["", "Too few"] : r.lb > 0.5 ? ["g", "Proven"] : r.hit >= 0.5 ? ["a", "Maybe"] : ["r", "Weak"];
    const barC = tag[0] === "g" ? "var(--up)" : tag[0] === "a" ? "#f5a524" : tag[0] === "r" ? "var(--dn)" : "#5b6b7c";
    const fire = r.dir ? '<span class="chip ' + (r.dir > 0 ? "g" : "r") + '">' + (r.dir > 0 ? "▲ firing" : "▼ firing") + '</span>' : "";
    const past = r.n ? "Past " + r.hits + "/" + r.n + " (" + hp.toFixed(0) + "%) · ▲ " + r.hu + "/" + r.nu + " · ▼ " + r.hd + "/" + r.nd + (r.rn ? " · last " + r.rn + ": " + r.rh + "/" + r.rn : "") : "No past cases in this stretch.";
    const live = r.lw + r.ll ? "Live " + r.lw + "W–" + r.ll + "L" : "Live: waiting for signals";
    html += '<div class="srk"><div class="rk' + (i === 0 && trusted && r.lb > 0.5 ? " g1" : "") + '">' + (i + 1) + '</div>' +
      '<div class="sn">' + r.name + '<span class="chip ' + tag[0] + '">' + tag[1] + '</span>' + fire + '</div>' +
      '<div class="sc">' + (r.n ? Math.round(r.lb * 100) : "—") + '<small>SAFE %</small></div>' +
      '<div class="sbar"><i style="width:' + (hp == null ? 0 : clamp(hp, 0, 100)) + '%;background:' + barC + '"></i><u></u></div>' +
      '<div class="sd"><span class="chip">' + (r.n ? "Past " + hp.toFixed(0) + "% · " + r.hits + "/" + r.n : "No past cases") + '</span>' + (r.n ? '<span class="chip g">▲ ' + r.hu + '/' + r.nu + '</span><span class="chip r">▼ ' + r.hd + '/' + r.nd + '</span>' + (r.rn ? '<span class="chip">last ' + r.rn + ': ' + r.rh + '/' + r.rn + '</span>' : '') : '') + '<span class="chip ' + (r.lw + r.ll ? (r.lw >= r.ll ? "g" : "r") : "") + '">' + (r.lw + r.ll ? "Live " + r.lw + "W–" + r.ll + "L" : "Live: waiting") + '</span></div></div>';
  });
  box.innerHTML = html + '</div>';
}

// ---------- entry & exit teller ----------
let CALLS = null, TELL = null;
const feeCents = (c, on) => (on == null ? $("#fee").checked : on) ? 7 * (c / 100) * (1 - c / 100) : 0;
function maxEntry(pw, margin) { for (let c = 99; c >= 1; c--) if (pw * 100 - c - feeCents(c) >= margin) return c; return 0; }
function sellTarget(fair, on) { for (let c = 1; c <= 99; c++) if (c - feeCents(c, on) >= fair) return c; return 99; }
function renderTeller(m, now) {
  const box = $("#tell"), chip = $("#tellChip");
  if (!m || !CALLS || CALLS.close !== S.close) {
    TELL = null;
    const why = !m ? "waiting for Coinbase price/strike" : "waiting for Call Maker calculation";
    const kNote = kalshiRequired() && !kFresh(now) ? " Kalshi is set to Required, so buys/auto wait, but analysis should still render." :
      kalshiOff() ? " Kalshi support is off; this uses Coinbase/model." :
      !kFresh(now) ? " Kalshi support is offline; this still uses Coinbase/model." : "";
    $("#tellSub").textContent = "Waiting · " + why;
    box.innerHTML = '<div class="empty">Teller waiting: ' + why + '.' + kNote + (DBG.errors[0] ? ' Last panel error: ' + escapeHtml(DBG.errors[0].where + ": " + DBG.errors[0].msg) : '') + '</div>';
    chip.textContent = "waiting"; chip.className = "chip a"; return;
  }
  let R = null; try { R = runPatterns(now); } catch (e) { logErr("teller-patterns", e); }
  const dev = R ? Math.abs(R.pUp - 0.5) : 0, patDir = R && dev >= 0.03 ? (R.pUp > 0.5 ? "UP" : "DOWN") : null, need = ST.minEdge, closing = m.left < 10;
  const sides = CALLS.rs.map((r) => {
    const ev = Math.max(r.a.evH, r.a.evS), opp = (!!patDir && patDir !== r.side) || (whaleProven() && !!WL.dir && WL.dir !== r.side);
    return {r, ev, opp, lim: maxEntry(r.a.pw, need), fair: r.a.pw * 100, v: closing ? "SKIP" : ev >= need && !opp ? "GO" : ev > 0 ? "WAIT" : "SKIP"};
  });
  const go = sides.filter((s) => s.v === "GO").sort((x, y) => y.ev - x.ev)[0];
  const b = go || sides.reduce((x, y) => y.ev > x.ev ? y : x), sd = b.r.side;
  const cls = b.v === "GO" ? "g" : b.v === "WAIT" ? "a" : "m";
  let title, why;
  if (closing) { title = "TOO LATE"; why = "This window is about to close. A new one opens in " + fmtLeft(m.left) + "."; }
  else if (b.v === "GO") {
    title = "GET IN · BUY " + sd;
    why = "Ask " + b.r.c + "¢ vs about " + b.fair.toFixed(0) + "¢ fair. Edge " + sg$(b.ev) + " per contract after fees. " + (b.r.pl === "SCALP" ? "Scalp +" + CALLS.tp + "¢ and get out." : "Hold to the close.") + (patDir === sd ? " Patterns agree." : "");
  } else if (b.v === "WAIT") {
    title = "WAIT";
    why = (b.opp ? sd + " looks fine on odds, but the signals lean the other way." : sd + " edge is thin (" + sg$(b.ev) + ")") + (b.lim ? " Wait for ask ≤ " + b.lim + "¢ (now " + b.r.c + "¢)." : ".");
  } else { title = "STAY OUT"; why = "Both sides cost more than they are worth right now."; }
  let html = '<div class="tsec">Get in · ' + fmtLeft(m.left) + ' left</div><div class="verdict"><div class="vt ' + cls + '">' + title + '</div><div class="vs">' + why + '</div></div><div>';
  for (const s of sides) {
    html += '<div class="trow"><span class="chip ' + (s.v === "GO" ? "g" : s.v === "WAIT" ? "a" : "") + '">' + s.v + '</span><span><b>' + (s.r.side === "UP" ? "▲ UP" : "▼ DOWN") + '</b> · ask ' + s.r.c + '¢ · fair ~' + s.fair.toFixed(0) + '¢</span><span class="r">' + (s.lim ? "buy ≤ " + s.lim + "¢" : "no good price") + '</span></div>';
  }
  html += '</div><div class="tsec">Get out · your open bets</div><div>';
  const opens = A.pos.filter((q) => q.status === "open" && q.close === S.close).reverse();
  let shown = 0, sells = 0; const exitV = {};
  for (const q of opens) {
    const bid = markC(q, m); if (bid == null) continue; shown++;
    const feeOn = feeOnFor(q), fair = (q.side === "UP" ? m.p : 1 - m.p) * 100, edge = bid - feeCents(bid, feeOn) - fair, pn = sellPnl(q, bid), tgt = sellTarget(fair, feeOn);
    let v = "HOLD", c2 = "", w;
    if (q.goal != null && exitPriceFor(q, bid) >= q.goal && !autoHoldQ(q)) { v = "SELL"; c2 = "g"; w = "Scalp goal hit (" + q.goal + "¢). Selling locks in " + sgn$(pn) + "."; }
    else if (autoHoldQ(q)) w = "Auto hold: follows your exit rules or settles at the close. Bid " + bid + "¢, fair ~" + fair.toFixed(0) + "¢.";
    else if (q.auto && q.plan !== "HOLD") w = "Auto scalp holds for its goal (" + q.goal + "¢) or settlement. Bid " + bid + "¢, fair ~" + fair.toFixed(0) + "¢.";
    else if (edge >= -0.5) { v = "SELL"; c2 = "g"; w = "Market pays " + bid + "¢ (fair ~" + fair.toFixed(0) + "¢). Locking in " + sgn$(pn) + "."; }
    else w = "Worth more held (~" + fair.toFixed(0) + "¢) than sold (" + bid + "¢). Target bid " + tgt + "¢.";
    exitV[q.id] = v; if (v === "SELL") sells++;
    html += '<div class="trow"><span class="badge ' + (q.side === "UP" ? "up" : "dn") + '">' + q.side + '</span><span><b>' + q.n + ' × ' + q.c + '¢</b> · bid ' + bid + '¢ · ' + sgn$(pn) + '</span><span class="chip ' + c2 + '">' + v + '</span><div class="xw">' + w + '</div></div>';
  }
  if (!shown) html += '<div class="empty">' + (opens.length ? "Waiting for sell prices…" : "No open bets.") + '</div>';
  TELL = {close: S.close, b, closing, patDir, exits: exitV, title, why, cls};
  box.innerHTML = html + '</div>';
  $("#tellSub").textContent = "Live · " + fmtLeft(m.left) + " left";
  chip.textContent = sells ? "SELL " + sells : closing ? "closing" : b.v;
  chip.className = "chip " + (sells || b.v === "GO" ? "g" : b.v === "WAIT" ? "a" : "");
}

const cents = (p) => clamp(Math.round(p * 100), 1, 99);
const feeFor = (n, c) => { const p = c / 100; return Math.ceil(0.07 * n * p * (1 - p) * 100 - 1e-9) / 100; };

// ---------- live P&L, scalp exit ----------
let armed = {id: null, t: 0};
function markC(q, m) {
  if (!m || q.close !== S.close || m.left < 1) return null;
  const now = nowS();
  if (kFresh(now) && K.m.ya != null && K.m.yb != null && K.m.ya - K.m.yb <= 30) { const b = q.side === "UP" ? K.m.yb : K.m.nb; if (b != null) return clamp(Math.round(b), 0, 99); }
  // Realistic positions never exit at a model-invented price.
  if (q.fillMode === "realistic" && !q.simulated) return null;
  return clamp(Math.round((q.side === "UP" ? m.p : 1 - m.p) * 100 - 1), 0, 99);
}
const exitPriceFor = (q, bid) => {
  if (!q || q.fillMode !== "realistic") return bid;
  const qt = quoteFor(q.side, model(nowS()) || {p: 0.5, left: 900});
  return lpExitFill({bid, slipC: q.slipC != null ? q.slipC : ST.slipC,
    left: Math.max(0, (q.close || nowS()) - nowS()), realistic: true,
    feeOn: feeOnFor(q), n: q.n, bidSize: qt.source === "kalshi" ? qt.bidSize : null}).price;
};
const sellPnl = (q, b) => { const x = exitPriceFor(q, b);
  return q.n * x / 100 - (feeOnFor(q) && x > 0 ? feeFor(q.n, x) : 0) - (q.cost || 0) - (q.fee || 0); };
function sell(id) {
  const q = A.pos.find((x) => x.id === id && x.status === "open"), m = model(nowS());
  if (q && q.live) return toast("Real order: sell it on Kalshi");
  const b = q ? markC(q, m) : null;
  if (b == null) return toast("Can't sell now");
  const x = exitPriceFor(q, b);
  const pnl = sellPnl(q, b), exitFee = feeOnFor(q) && x > 0 ? feeFor(q.n, x) : 0;
  A.balance += (q.cost || 0) + (q.fee || 0) + pnl; q.status = "sold"; q.sold = x; q.exitBid = b;
  q.exitSlip = b - x; q.ts = nowS(); q.pnl = pnl; q.final = null;
  q.exitFee = exitFee; q.feeTotal = (q.fee || 0) + exitFee;
  updateLossStreak(pnl);
  save(); dirty = true; toast("Sold " + q.side + " #" + q.id + " at " + x + "¢" + (q.exitSlip ? " (bid " + b + "¢ − " + q.exitSlip + "¢ slip)" : "") + " · " + sgn$(pnl));
  sendWebhook("SOLD " + q.side + " #" + q.id + " @ " + x + "¢ · " + sgn$(pnl));
}
function done(q, win, final, src) {
  if (q.status !== "open") return;
  const payout = win ? q.n : 0;
  A.balance += payout;
  q.status = win ? "won" : "lost"; q.pnl = payout - q.cost - q.fee; q.final = final; q.src = src;
  updateLossStreak(q.pnl);
  save(); dirty = true;
  const msg = (win ? "Won " : "Lost ") + sgn$(q.pnl) + " on " + q.side + " #" + q.id;
  toast(msg); sendWebhook(msg);
}
// ---------- settlement of finished windows ----------
// Official Kalshi result when the bet was placed on a real Kalshi market; otherwise the average
// of the last 60 s of Coinbase ticks (or the closing 1-min candle) against the strike.
function finalPx(close) {
  const w = S.ticks.filter(([t]) => t >= close - 60 && t <= close);
  if (w.length >= 3) return {px: avg(w.map((x) => x[1])), src: "avg"};
  const c = S.candles.find((x) => x[0] === close - 60);
  return c ? {px: c[2], src: "candle"} : null;
}
const resSeen = new Map(); let resLast = 0;
async function kalshiResult(q) {
  if (kalshiOff() || busy.has(q.id)) return;
  const t = Date.now(), c = resSeen.get(q.ticker);
  if (c && c.res) { q.kres = c.res; return; }
  const tries = c ? (c.tries || 0) : 0, backoff = tries < 5 ? 60000 : 300000;
  if (t - resLast < 2000 || (c && t - c.at < backoff) || tries >= 20 || t / 1000 - q.close > 7200) return;
  resLast = t; resSeen.set(q.ticker, {at: t, tries: tries + 1});
  busy.add(q.id);
  try {
    const r = await fetch(KAPI + "/markets/" + encodeURIComponent(q.ticker));
    const d = await r.json(), mk = d && d.market;
    if (mk && (mk.result === "yes" || mk.result === "no")) { q.kres = mk.result; resSeen.get(q.ticker).res = mk.result; }
  } catch (e) {}
  busy.delete(q.id);
}
function voidBet(q) {
  if (q.status !== "open") return;
  A.balance += q.cost + q.fee; q.status = "void"; q.pnl = 0;
  save(); dirty = true; toast("Bet #" + q.id + " voided (no price data), refunded");
}
function settle(now) {
  for (const q of A.pos.slice()) {
    if (q.close == null || now < q.close + 2) continue;
    const open = q.status === "open";
    if (!open && !(q.status === "sold" && q.out == null)) continue;
    if (q.ticker && !q.kres && (!q._kt || now - q._kt > 6)) { q._kt = now; kalshiResult(q); }
    const staleHist = q._histReq && !q._histDone && now - (q._histAt || 0) > 30;
    if (open && now > q.close + 60 && (!q._histReq || staleHist)) {
      q._histReq = true; q._histAt = now;
      loadHistCandle(q.close).then((ok) => { q._histDone = true; q._histOk = !!ok; dirty = true; });
    }
    const fin = finalPx(q.close);
    let win = null, src = "";
    if (q.kres) { win = (q.kres === "yes") === (q.side === "UP"); src = "kalshi"; }
    else if (fin && q.strike != null && (!q.ticker || now > q.close + 90)) { win = (fin.px >= q.strike) === (q.side === "UP"); src = fin.src; }
    if (win == null) {
      if (open && now > q.close + 1800 && q._histDone) voidBet(q);
      continue;
    }
    if (open) done(q, win, fin ? fin.px : null, src);
    else { q.out = win ? 1 : 0; save(); }
  }
}
function settleAll(now) {
  const origW = activeWallet, origA = A;
  for (const w of W.list) {
    if (!w.data || !Array.isArray(w.data.pos)) continue;
    activeWallet = w; A = w.data;
    settle(now);
  }
  activeWallet = origW; A = origA;
}
// ---------- Solo Risk Guardrails & Local Webhook ----------
function todayRealizedPnl() {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const ts = start.getTime() / 1000;
  return A.pos.filter(q => q.status !== "open" && q.status !== "void" && q.pnl != null && (q.close || q.t) >= ts)
              .reduce((s, q) => s + q.pnl, 0);
}
function updateLossStreak(pnl) {
  if (ST.tradeCooldownOn === false) return;
  const n = Math.max(0, parseInt(ST.lossStreakN, 10) || 0);
  if (!n || pnl >= 0) return;
  const closeTime = (q) => q.status === "sold" && q.ts ? q.ts : (q.close != null ? q.close : q.t);
  const closed = A.pos.filter(q => q.status !== "open" && q.status !== "void" && q.pnl != null)
    .sort((a, b) => closeTime(a) - closeTime(b)).slice(-n);
  if (closed.length === n && closed.every(q => q.pnl < 0)) {
    ST.cooldownUntil = nowS() + (Math.max(1, +ST.lossStreakMin || 15) * 60);
    saveST();
    toast("Loss streak hit — cooldown active for " + ST.lossStreakMin + "m");
  }
}
function checkRiskGuardrail() {
  const now = nowS();
  if (ST.tradeCooldownOn !== false && ST.cooldownUntil && now < ST.cooldownUntil) {
    return "Loss-streak cooldown (" + fmtLeft(ST.cooldownUntil - now) + " left)";
  }
  if (ST.dailyLossOn && ST.dailyLossLimit > 0 && todayRealizedPnl() <= -Math.abs(ST.dailyLossLimit)) {
    return "Daily loss limit reached (" + sgn$(todayRealizedPnl()) + " / -" + fmt$(ST.dailyLossLimit, 0) + ")";
  }
  if (ST.activeTradeLimitOn !== false && ST.maxOpenPos > 0) {
    const openN = A.pos.filter(q => q.status === "open").length;
    if (openN >= ST.maxOpenPos) return "Max open positions cap (" + openN + "/" + ST.maxOpenPos + ")";
  }
  return null;
}
let lastHookAt = 0, hookState = "";
function isPrivateHost(h) {
  h = String(h || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const p = h.split(".").map(Number);
    return p[0] === 10 || p[0] === 127 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 0;
  }
  if (h.includes(":")) return h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
  return false;
}
function sendWebhook(content, dryRun) {
  if (!PROF.webhookUrl || (!PROF.webhookOn && !dryRun)) return;
  try { const u = new URL(PROF.webhookUrl); if (u.protocol !== "https:" || isPrivateHost(u.hostname)) return; } catch(e) { return; }
  const now = nowS();
  if (!dryRun && now - lastHookAt < 4) return;
  lastHookAt = now;
  const said = "[BTC 15m Paper] " + content;
  let isTelegram = false;
  try { isTelegram = /(^|\.)telegram\.org$/i.test(new URL(PROF.webhookUrl).hostname); } catch (e) {}
  const body = isTelegram ? {text: said} : {content: said};
  if (isTelegram) {
    try { const chat = new URL(PROF.webhookUrl).searchParams.get("chat_id"); if (chat) body.chat_id = chat; } catch (e) {}
  }
  const payload = JSON.stringify(body);
  const done = (ok, text) => {
    hookState = text;
    if (dryRun) toast(text);
    if ($("#intHookState")) $("#intHookState").textContent = text;
  };
  if (dryRun) {
    fetch(PROF.webhookUrl, {method: "POST", headers: {"Content-Type": "application/json"}, body: payload})
      .then(r => done(r.ok, r.ok ? "Test webhook sent" : window.__lpErr(r.status, "Webhook")))
      .catch(() => done(false, "Webhook blocked (CORS/network)"));
  } else {
    fetch(PROF.webhookUrl, {method: "POST", headers: {"Content-Type": "application/json"}, body: payload})
      .then(r => done(r.ok, r.ok ? "Configured (local)" : window.__lpErr(r.status, "Webhook")))
      .catch(() => done(false, "Webhook blocked (CORS/network)"));
  }
}

// ---------- betting ----------

/* Multi-tab leader lease: only one tab may auto-trade or mirror to Kalshi LIVE */
window.__lpTabId = Math.random().toString(36).slice(2);
window.__lpIsLeader = function(){
  if(window.__lpDead)return false;
  try{
    const key="livepred_tab_lease", now=Date.now();
    const cur=JSON.parse(localStorage.getItem(key)||"null");
    if(!cur || cur.id===window.__lpTabId || now-cur.t>6000){
      localStorage.setItem(key,JSON.stringify({id:window.__lpTabId,t:now}));
      return true;
    }
    return false;
  }catch(e){return true;}
};
setInterval(()=>{window.__lpIsLeader();},3000);
let KN = {configured: false, killed: true, route: "worker"};
async function knRefresh() {
  try { if (window.__lpKalshi) KN = await window.__lpKalshi.state(); } catch (e) {}
  return KN;
}
window.__lpKnRefresh = knRefresh;
async function kalshiMirror(q) {
  if (!ST.kDemo) return;
  if (!q.ticker) return toast("Paper only: no fresh Kalshi quote, nothing sent");
  if (!window.__lpIsLeader()) return toast("Kalshi LIVE blocked: another Livepred tab is the leader");
  // Native direct route (device key): same gates, kill checked locally
  // fail-closed, caps re-enforced in native plugin. No Worker/token needed.
  const kn = await knRefresh();
  if (kn && kn.configured) {
    if (kn.killed) return toast("Blocked: kill switch is on");
    q.live = true; save();
    try {
      const j = await window.__lpKalshi.order({ticker: q.ticker,
        side: q.side === "UP" ? "yes" : "no", count: q.n, price: q.c,
        ref: q.id + "-" + Math.floor(q.t)});
      q.kdemo = j.order_id || "sent";
      if (!j.filled) { q.live = false; undo(q.id); return toast("Kalshi LIVE: not filled, bet removed"); }
      if (j.filled < q.n) toast("Kalshi LIVE: only " + j.filled + " of " + q.n + " filled. Check Kalshi.");
      save();
    } catch (e) {
      q.kdemo = "failed"; save();
      toast("Kalshi LIVE: " + ((e && e.message) || "direct order failed"));
    }
    return;
  }
  const tk = (localStorage.getItem("btc15_rec_token") || "").trim(); if (!tk) return toast("Kalshi LIVE: set your recorder token first");
  // Kill-switch check against the real endpoint with auth (the old /api/status call
  // had no token and no killed field, so it never actually checked). Cached 15s to
  // coalesce bursts; unknown status blocks the order (fail closed).
  try {
    if (!window.__lpKillCache || Date.now() - window.__lpKillCache.at > 15000) {
      const r = await fetch("/api/klive/status", {headers: {Authorization: "Bearer " + tk}});
      if (!r.ok) throw new Error("status " + r.status);
      window.__lpKillCache = {at: Date.now(), killed: !!(await r.json()).killed};
    }
    if (window.__lpKillCache.killed) return toast("Blocked: kill switch is on");
  } catch(e) { return toast("Kalshi LIVE blocked: couldn't verify kill switch — nothing sent"); }
  q.live = true; save();
  fetch("/api/klive/order", {method: "POST", headers: {Authorization: "Bearer " + tk, "Content-Type": "application/json"}, body: JSON.stringify({ticker: q.ticker, side: q.side === "UP" ? "yes" : "no", count: q.n, price: q.c, ref: q.id + "-" + Math.floor(q.t)})})
    .then((r) => r.json().then((j) => ({ok: r.ok, j}))).then(({ok, j}) => { q.kdemo = ok ? (j.order_id || "sent") : "failed"; if (!ok) toast("Kalshi LIVE: " + (j.error || "order failed"));
      else if (!j.filled) { q.live = false; undo(q.id); return toast("Kalshi LIVE: not filled, bet removed"); }
      else if (j.filled < q.n) toast("Kalshi LIVE: only " + j.filled + " of " + q.n + " filled. Check Kalshi."); save(); })
    .catch(() => toast("Kalshi LIVE: could not reach the worker"));
}
function bet(side, opts) {
  if (opts && opts.auto && !window.__lpIsLeader()) return;
  const now = nowS(), m = model(now);
  if (!m) return toast("Waiting for live price…");
  if (m.left < 10) return toast("Window closing. Wait for the next one.");
  if (kalshiRequired() && !kFresh(now)) return toast("Kalshi is set to Required — waiting for a fresh Kalshi quote.");
  const block = checkRiskGuardrail();
  if (block) return toast("Blocked: " + block);
  const stake = ((opts && opts.auto && +ST.autoStakePct > 0) ? Math.max(1, A.balance * ST.autoStakePct / 100) : parseFloat($("#stake").value)) * (opts && opts.stakeFrac ? clamp(opts.stakeFrac, 0.1, 1) : 1);
  if (!(stake > 0)) return toast("Enter a stake above $0");
  const qt = quoteFor(side, m, now), ask = qt.ask, ov = parseInt($("#entry").value, 10);
  if (!(opts && opts.auto) && ov >= 1 && ov <= 99 && ov < ask) return toast("Entry limit below ask (" + ask + "¢). Order would not fill.");
  const realistic = realisticOn(), feeOn = realistic ? true : $("#fee").checked;
  const chk = lpFillCheck({realistic, quote: qt, left: m.left, auto: !!(opts && opts.auto)});
  if (!chk.ok) return toast("No fill: " + chk.reason);
  const fill = lpEntryFill({stake, ask, slipC: ST.slipC, left: m.left,
    realistic, feeOn, askSize: qt.source === "kalshi" ? qt.askSize : null});
  if (!fill.ok) return toast("No fill: " + fill.reason);
  const c = fill.price, n = fill.n, cost = fill.cost, fee = fill.fee;
  if (cost + fee > A.balance + 1e-9) return toast("Not enough balance (" + fmt$(A.balance) + ")");
  A.balance -= cost + fee;
  const tp = clamp(parseInt($("#tp").value, 10) || 5, 1, 40), goal = Math.min(c + tp, 99);
  const sp = n * (goal - c) / 100 - fee - (feeOn ? feeFor(n, goal) : 0);
  const patList = (PS.res && PS.res.rows) ? PS.res.rows.filter(r => r.dir).map(r => r.name) : [];
  const q = {
    id: A.nid++, side, n, c, cost, fee, feeOn, feeTotal: fee, strike: S.strike, close: S.close, t: now, btc: S.price, status: "open", pnl: null,
    ticker: qt.source === "kalshi" ? K.m.t : null, p: +m.p.toFixed(3), tp, goal, sp, note: "", tags: "",
    leftAtEntry: Math.round(m.left), sigmaAtEntry: +S.sigma.toExponential(2), kalshiFresh: qt.source === "kalshi" && qt.ageS <= 10, kalshiMode: kalshiMode(), quoteSource: qt.source,
    fillMode: realistic ? "realistic" : "legacy", simulated: !!chk.simulated,
    entryAsk: qt.ask, entryBid: qt.bid, entrySpread: chk.spread, quoteAgeS: qt.ageS != null ? Math.round(qt.ageS) : null,
    slipC: fill.slip, leftover: +fill.leftover.toFixed(2), partial: !!fill.partial,
    activePatterns: patList, whaleDir: WL.dir || null
  };
  if (opts && opts.auto) {
    q.auto = true; q.pw = +opts.pw.toFixed(3); q.pa = opts.pa; q.plan = opts.plan || "SCALP"; q.amode = opts.amode || "signal";
    if (opts.dip != null) q.dip = opts.dip;
    if (opts.recentHigh != null) q.recentHigh = opts.recentHigh;
    if (opts.autoReason) { q.autoReason = opts.autoReason; if (!q.note) q.note = opts.autoReason; }
    if (opts.probe) q.probe = true;
    if (opts.timingWhy) q.timingWhy = opts.timingWhy;
    if (opts.aiState) q.aiState = opts.aiState;
    if (opts.aiCall) { q.aiCall = opts.aiCall; q.aiConf = opts.aiConf; }
  }
  A.pos.push(q); save(); dirty = true;
  if (ST.vibrate && navigator.vibrate) navigator.vibrate(15);
  const msg = (opts && opts.auto ? "Auto bought " : "Bought ") + n + " " + side + " @ " + c + "¢" +
    (realistic && fill.slip ? " (ask " + ask + "¢ + " + fill.slip + "¢ slip)" : "") +
    (chk.simulated ? " · SIMULATED (stale/model quote)" : "") +
    " · " + fmt$(cost + fee) + (fill.leftover > 0.005 ? " · " + fmt$(fill.leftover) + " unspent" : "") +
    " · scalp " + sgn$(sp) + " at bid ≥ " + (goal + (realistic ? lpSlipC(ST.slipC, m.left) : 0)) + "¢";
  toast(msg, opts && opts.auto ? undefined : q.id);
  sendWebhook(msg);
  try { kalshiMirror(q); } catch (e) {}
}
function undo(id) {
  const i = A.pos.findIndex((q) => q.id === id && q.status === "open");
  if (i < 0) return;
  if (A.pos[i].live) return toast("Real order: manage it on Kalshi");
  const q = A.pos[i]; A.balance += q.cost + q.fee; A.pos.splice(i, 1); save(); dirty = true;
}
let toastT = null;
function toast(msg, undoId) {
  const t = $("#toast"); if (!t) return;
  t.textContent = "";
  const s = document.createElement("span"); s.textContent = msg; t.appendChild(s);
  if (undoId) { const b = document.createElement("button"); b.textContent = "Undo"; b.onclick = () => { undo(undoId); hideToast(); }; t.appendChild(b); }
  t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(hideToast, undoId ? 5000 : 2600);
}
const hideToast = () => { const t = $("#toast"); if (t) t.classList.remove("show"); };

// ---------- UI Sync ----------
let lastList = 0, lastAn = 0, lastTell = 0;
function ui(now) {
  const m = model(now);
  try { renderMom(); } catch (e) { logErr("momentum", e); }
  try { renderStakes(); } catch (e) { logErr("stakes", e); }
  const age = now - S.lastTickAt;
  const live = S.wsOk && age < 5;
  $("#dot").style.background = live ? "var(--up)" : age < 8 ? "#f5a524" : "var(--dn)";
  $("#status").textContent = live ? "LIVE" : age < 8 ? "POLLING" : "OFFLINE";
  const kf = kFresh(now), kmode = kalshiMode();
  $("#ks").classList.toggle("on", kf);
  $("#ks").textContent = kf ? "KALSHI ✓" : kmode === "off" ? "KALSHI OFF" : kmode === "required" ? "KALSHI —" : "KALSHI OPT";

  // Update status strip
  $("#stCbDot").className = "st-dot " + (live ? "ok" : age < 8 ? "warn" : "err");
  $("#stCbTxt").textContent = live ? "Live" : age < 8 ? "Polling" : "Offline";
  $("#stKsDot").className = "st-dot " + (kf ? "ok" : kmode === "required" ? "err" : "warn");
  $("#stKsTxt").textContent = kf ? "Synced" : kmode === "off" ? "Off" : kmode === "required" ? "Required offline" : "Optional offline";
  $("#stAtDot").className = "st-dot " + (ST.auto ? "ok" : "");
  $("#stAtTxt").textContent = ST.auto ? "Active" : "Off";
  const riskMsg = checkRiskGuardrail();
  $("#stRiskDot").className = "st-dot " + (riskMsg ? "err" : "ok");
  $("#stRiskTxt").textContent = riskMsg ? "Paused" : "Clear";
  $("#riskBanner").hidden = !riskMsg;
  if (riskMsg) $("#riskBannerTxt").textContent = riskMsg;
  $("#riskOverrideBtn").hidden = !(riskMsg && riskMsg.indexOf("Loss-streak cooldown") === 0);
  $("#stWalletName").textContent = activeWallet.name;

  if (!m) return;
  const diff = S.price - S.strike;
  const diffTxt = (diff >= 0 ? "+" : "-") + fmt$(Math.abs(diff)).replace("-", "") + " vs target";
  const left = Math.floor(m.left);
  const cdTxt = String(Math.floor(left / 60)).padStart(2, "0") + ":" + String(left % 60).padStart(2, "0");
  const deg = (m.left / WINDOW * 360).toFixed(1) + "deg";
  const closeTxt = "closes " + fmtT(S.close);
  const sNote = S.strikeSrc === "kalshi" ? "Kalshi target" : S.strikeSrc === "live" ? "est. (opened mid-window)" : "";

  $("#price").textContent = fmt$(S.price); $("#delta").textContent = diffTxt; $("#delta").style.color = diff >= 0 ? "var(--up)" : "var(--dn)";
  $("#strike").textContent = fmt$(S.strike); $("#strikeNote").textContent = sNote;
  $("#cd").textContent = cdTxt; $("#ring").style.setProperty("--deg", deg); $("#closeAt").textContent = closeTxt;

  // Home Hero mirrors
  $("#hPrice").textContent = fmt$(S.price); $("#hDelta").textContent = diffTxt; $("#hDelta").style.color = diff >= 0 ? "var(--up)" : "var(--dn)";
  $("#hStrike").textContent = fmt$(S.strike); $("#hStrikeNote").textContent = sNote;
  $("#hCd").textContent = cdTxt; $("#hRing").style.setProperty("--deg", deg); $("#hCloseAt").textContent = closeTxt;

  const ksuf = kf ? (realisticOn() ? " · Kalshi ask + slip" : " · Kalshi ask") : kmode === "off" ? " · model est." : " · model est. (Kalshi support offline)";
  $("#upc").textContent = effAskC("UP", m, now) + "¢"; const stk = parseFloat($("#stake").value) || 10, ou = odds("UP", effAskC("UP", m, now), stk), od2 = odds("DOWN", effAskC("DOWN", m, now), stk);
  $("#upp").textContent = (m.p * 100).toFixed(0) + "% chance · " + pc(ou.win) + " if win" + ksuf;
  $("#dnc").textContent = effAskC("DOWN", m, now) + "¢"; $("#dnp").textContent = ((1 - m.p) * 100).toFixed(0) + "% chance · " + pc(od2.win) + " if win" + ksuf;
  const ok = m.left >= 10 && (!kalshiRequired() || kf);
  $("#up").disabled = !ok; $("#down").disabled = !ok;
  const buyNote = $("#buyFeedNote");
  if (buyNote) buyNote.textContent = kalshiRequired() && !kf ? "Kalshi is set to Required, so buys wait for a fresh Kalshi quote. Paper money only." :
    kf ? "Paper money only. Quotes are using Kalshi support data." :
    kmode === "off" ? "Paper money only. Kalshi support is off; quotes are Coinbase/model estimates." :
    "Paper money only. Kalshi support is offline; Coinbase/model estimates keep the app running.";
  samplePaths(m, now);
  try {
    refreshWindowPrediction();
    const pe = $("#predictionStatus"); if (pe) pe.innerHTML = predictionStatusHTML();
    const latestGraded = [...PRED_HIST].reverse().find((f) => f.res && f.res.candleErrs && f.res.candleErrs.some(Number.isFinite));
    const curErrs = latestGraded ? latestGraded.res.candleErrs : null;
    const wrong = wrongCandleCount(curErrs);
    const we = $("#wrongCandles");
    if (we) {
      if (ST.showWrongCandles === false) { we.style.display = "none"; }
      else {
        we.style.display = "";
        we.textContent = !curErrs ? "wrong candles: awaiting a graded forecast" :
          (wrong ? wrong + " wrong candle" + (wrong === 1 ? "" : "s") + " · last graded " + fmtT(latestGraded.for) : "0 wrong candles · last graded " + fmtT(latestGraded.for) + " · all inside tolerance");
      }
    }
    const wcEl = $("#s_wcReadout");
    if (wcEl) {
      const cal = forecastCalibration();
      const fixes = Array.isArray(cal.perCandle) ? cal.perCandle.map((v) => v == null ? "—" : (v * 100 >= 0 ? "+" : "") + (v * 100).toFixed(3)).join(" ") : "";
      wcEl.textContent = ST.showWrongCandles === false ? "Wrong-candle readout is hidden." :
        !cal.n ? "No graded forecasts yet. Wrong-candle learning starts once forecasts close." :
        "Learned per-minute correction (%): " + fixes + " · " + cal.totalWrong + " wrong candles across " + cal.n + " graded windows";
    }
  } catch(e) { logErr("forecast", e); }
  try { maybeAutoAskAI(now); } catch(e) {}
  try {
    const coach = $("#tradeCoachText");
    if (coach) {
      const bb = bestBet(m);
      const side = m.p >= 0.5 ? "UP" : "DOWN", prob = Math.round(Math.max(m.p,1-m.p)*100), ask = askC(side,m);
      const stale = now-S.lastTickAt>8;
      const dist = S.price - S.strike;
      let patTxt = "";
      try {
        const pr = PS.res && PS.res.rows ? PS.res.rows.filter(r => r.dir && r.n >= ST.minN) : [];
        if (pr.length) {
          const top = pr.slice().sort((a,b) => (b.hit || 0) - (a.hit || 0))[0];
          patTxt = top.name + " " + (top.dir > 0 ? "UP" : "DOWN") + (top.hit != null ? " (" + Math.round(top.hit*100) + "% hit)" : "");
        }
      } catch (e) {}
      const leanLab = '<span class="chip ' + (side === "UP" ? "g" : "r") + '">Model lean ' + side + ' ' + prob + '%</span>';
      const betLab = bb ? '<span class="chip ' + (bb.verdict === "GO" ? "g" : "a") + '">Best bet ' + bb.side + ' · ' + (bb.edgeAfterFees >= 0 ? "+" : "") + (bb.edgeAfterFees*100).toFixed(1) + '¢ · ' + bb.verdict + '</span>' : '<span class="chip a">Best bet —</span>';
      coach.innerHTML = stale ? '<div class="tiny">Live BTC feed is stale. Auto entries are paused until fresh prices return.</div>' :
        '<div class="tiles"><div class="tile"><span>Model lean</span><b style="color:' + (side === "UP" ? "var(--up)" : "var(--dn)") + '">' + side + ' ' + prob + '%</b></div>' +
        '<div class="tile"><span>Best bet</span><b>' + (bb ? bb.side + ' @ ' + bb.ask + '¢' : '—') + '</b></div>' +
        '<div class="tile"><span>Vs strike</span><b>' + (dist >= 0 ? "+" : "-") + fmt$(Math.abs(dist), 0) + '</b></div>' +
        '<div class="tile"><span>Time left</span><b>' + fmtLeft(m.left) + '</b></div></div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">' + leanLab + betLab + '</div>' +
        (patTxt ? '<div style="margin-top:6px"><span class="chip a">' + patTxt + '</span></div>' : "") +
        '<div class="tiny" style="margin-top:6px">Break-even ' + (bb ? bb.breakEvenPct.toFixed(0) + '% · ' : '') + (bb ? (bb.verdict === "GO" ? "edge clears your " + ST.minEdge + "¢ minimum." : "edge is under your " + ST.minEdge + "¢ minimum — wait.") : "waiting for live odds.") + '</div>';
    }
  } catch(e) {}

  if (now - lastAn > 3) { lastAn = now; try { runAnalysis(m, now); } catch (e) { logErr("call-maker", e); } if (ST.showPat) { try { renderPatterns(now); } catch (e) { logErr("patterns", e); } } if (ST.showBoard) { try { renderBoard(now); } catch (e) { logErr("scoreboard", e); } } try { renderWhales(now); } catch (e) { logErr("whales", e); } if (ST.showForecaster !== false) { try { renderForecaster(now); } catch (e) { logErr("forecaster", e); } } try { renderAuto(now); } catch (e) { logErr("auto-card", e); } dirty = true; }
try { const _fcEl = $("#predictionStatus"); if (_fcEl) _fcEl.setAttribute("aria-live", "polite"); _fcEl.setAttribute("aria-atomic", "false"); } catch (e) {}
  if ((ST.showTell || ST.auto) && now - lastTell > 1) { lastTell = now; try { renderTeller(m, now); } catch (e) { logErr("teller", e); } try { autoTrade(m, now); } catch (e) { logErr("auto-trade", e); } }
  if (ST.auto && PROF.aiOn && PROF.aiEndpoint) { try { runAutoAI(now); } catch (_) {} }
  if (dirty || now - lastList > 1) {
    renderLists();
    if (curView === "home") renderHome();
    if (curView === "plugins") { updatePluginFeedStatus(); renderAI(); }
    lastList = now; dirty = false;
  }
}

function getStats() {
  let wins = 0, losses = 0, realized = 0, unreal = 0, openCount = 0;
  const mm = model(nowS());
  for (const q of A.pos) {
    if (q.status === "open") { openCount++; const b = markC(q, mm); if (b != null) unreal += sellPnl(q, b); }
    else {
      if (q.status === "won" || (q.status === "sold" && q.pnl > 0)) wins++;
      if (q.status === "lost" || (q.status === "sold" && q.pnl < 0)) losses++;
      if (q.pnl != null) realized += q.pnl;
    }
  }
  return {wins, losses, realized, unreal, tot: realized + unreal, openCount, wr: wins + losses ? Math.round(wins / (wins + losses) * 100) : 0};
}

function renderHome() {
  const st = getStats();
  $("#hBal").textContent = fmt$(A.balance);
  $("#hWalletSub").textContent = activeWallet.name + " · local wallet";
  $("#hPnl").textContent = sgn$(st.tot); $("#hPnl").style.color = st.tot >= 0 ? "var(--up)" : "var(--dn)";
  $("#hPnlSub").textContent = "realized " + sgn$(st.realized) + " · open " + sgn$(st.unreal);
  $("#hRec").textContent = st.wins + "W–" + st.losses + "L";
  $("#hWinRate").textContent = st.wr + "% win rate";
  $("#hOpen").textContent = st.openCount;
  $("#hTotalTrades").textContent = A.pos.length + " total trades";

  if (TELL && TELL.title && TELL.close === S.close) {
    $("#hVerdict").textContent = TELL.title;
    $("#hVerdict").className = "vt " + TELL.cls;
    $("#hVerdictSub").textContent = TELL.why;
  } else {
    $("#hVerdict").textContent = "—";
    $("#hVerdict").className = "vt";
    $("#hVerdictSub").textContent = "Waiting for the live teller…";
  }
  const box = $("#hRecent");
  const recent = A.pos.slice(-5).reverse();
  if (!recent.length) { box.innerHTML = '<div class="empty">No trades yet. Open the Live Terminal to place your first paper bet.</div>'; return; }
  box.innerHTML = recent.map(q => {
    const cls = q.status === "won" || (q.status === "sold" && q.pnl > 0) ? "win" : q.status === "lost" || (q.status === "sold" && q.pnl < 0) ? "lose" : "";
    const right = q.status === "open" ? "OPEN" : q.status === "void" ? "VOID" : sgn$(q.pnl || 0);
    return '<div class="pos"><div><span class="badge ' + (q.side === "UP" ? "up" : "dn") + '">' + q.side + '</span>' + (q.auto ? '<span class="badge" style="background:#223142;color:var(--mut)">AUTO</span>' : '') + '<b>' + q.n + ' × ' + q.c + '¢</b></div><div class="r ' + cls + '"><b>' + right + '</b></div><div class="tiny" style="grid-column:1/-1">' + fmtT(q.t) + ' · Target ' + fmt$(q.strike) + (q.note ? ' · ' + escapeHtml(q.note) : '') + '</div></div>';
  }).join("");
}

function escapeHtml(str) { return String(str || "").replace(/[&<>"']/g, s => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[s])); }

function renderLists() {
  const st = getStats();
  $("#bal").textContent = fmt$(A.balance);
  const p = $("#pnl"); p.textContent = sgn$(st.tot); p.style.color = st.tot >= 0 ? "var(--up)" : "var(--dn)";
  $("#pnls").textContent = "realized " + sgn$(st.realized) + " · open " + sgn$(st.unreal);
  { const opn = A.pos.filter(q => q.status === "open"), play = opn.reduce((t, q) => t + (q.cost || 0), 0);
    $("#balWallet").textContent = activeWallet.name; $("#balPlay").textContent = fmt$(play);
    $("#balEq").textContent = opn.length ? "Equity " + fmt$(A.balance + play + st.unreal) + " incl. " + opn.length + " open" : "Cash available";
    const cl = A.pos.filter(q => q.status !== "open" && q.status !== "void" && q.pnl != null).sort((a, b) => a.t - b.t); let cum = 0; const sr = [0]; cl.forEach(q => { cum += q.pnl; sr.push(cum); });
    const sp = $("#balSpark"); if (sp) { if (sr.length < 2) sp.innerHTML = ""; else { const lo = Math.min(...sr), r = (Math.max(...sr) - lo) || 1; sp.innerHTML = '<polyline fill="none" stroke="' + (cum >= 0 ? "var(--up)" : "var(--dn)") + '" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke" points="' + sr.map((v, i) => (i / (sr.length - 1) * 118 + 1).toFixed(1) + "," + (38 - (v - lo) / r * 36).toFixed(1)).join(" ") + '"/>'; } } }
  $("#rec").textContent = st.wins + "W–" + st.losses + "L" + (st.wins + st.losses ? " · " + st.wr + "%" : "");

  const el = $("#list"); el.textContent = "";
  const mm = model(nowS());
  const rows = S.tab === "open" ? A.pos.filter((q) => q.status === "open").reverse()
                                : A.pos.filter((q) => q.status !== "open").reverse().slice(0, 60);
  if (S.tab === "open" && rows.some((q) => markC(q, mm) != null)) { const sa = document.createElement("button"); const cf = armed.id === "all" && nowS() - armed.t < 3; sa.className = "sellbtn sellall" + (cf ? " cf" : ""); sa.dataset.sellall = "1"; sa.textContent = cf ? "Confirm sell all" : "Sell all"; el.appendChild(sa); }
  if (!rows.length) { const e = document.createElement("div"); e.className = "empty"; e.textContent = S.tab === "open" ? "No open bets. Tap BUY UP or BUY DOWN." : "No settled bets yet."; el.appendChild(e); return; }
  for (const q of rows) {
    const div = document.createElement("div"); div.className = "pos";
    const side = q.side === "UP" ? "up" : "dn";
    let right = "", sub = "", cls = "";
    if (q.status === "open") {
      const winning = S.price != null && ((S.price >= q.strike) === (q.side === "UP"));
      cls = winning ? "win" : "lose";
      const bb = markC(q, mm), basis = q.cost + q.fee;
      if (bb != null) { const pn = sellPnl(q, bb); cls = pn >= 0 ? "win" : "lose"; right = sgn$(pn) + " (" + pc(pn / basis * 100) + ")"; q._val = q.n * bb / 100; q._bb = bb; }
      else { right = winning ? "winning" : "losing"; q._val = null; }
      sub = "Target " + fmt$(q.strike) + " · " + (winning ? "winning" : "losing") + " · " + fmtLeft(Math.max(q.close - nowS(), 0)) + " left";
    } else {
      cls = q.status === "won" || (q.status === "sold" && q.pnl > 0) ? "win" : q.status === "lost" || (q.status === "sold" && q.pnl < 0) ? "lose" : "";
      right = q.status === "void" ? "void (refund)" : sgn$(q.pnl);
      sub = (q.status === "sold" ? "Sold at " + q.sold + "¢ · " : "") + "Target " + fmt$(q.strike) + (q.final ? " → final " + fmt$(q.final) : "") + " · " + fmtT(q.close);
    }
    const l = document.createElement("div");
    l.innerHTML = '<span class="badge ' + side + '">' + q.side + "</span>" + (q.auto ? '<span class="badge" style="background:#223142;color:var(--mut)">AUTO</span>' : "") + "<b>" + q.n + " × " + q.c + "¢</b>";
    const r = document.createElement("div"); r.className = "r " + cls; r.textContent = right;
    const s = document.createElement("div"); s.className = "tiny"; s.textContent = sub; s.style.gridColumn = "1 / -1";
    div.append(l, r, s);
    if (q.status === "open") {
      r.classList.add("pl");
      if (q._val != null) { const v = document.createElement("div"); v.className = "valrow"; v.innerHTML = "<span>Value now " + fmt$(q._val) + " (" + q._bb + "¢)</span><span>Paid " + fmt$(q.cost + q.fee) + "</span>"; div.appendChild(v); }
      const b = markC(q, mm), x = document.createElement("div"), t = document.createElement("span");
      x.className = "tiny"; x.style.cssText = "grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:8px";
      t.textContent = (b != null ? "Sell all " + q.n + " now → " + sgn$(sellPnl(q, b)) : "Awaiting result") + (q.goal != null ? " · scalp goal " + q.goal + "¢ = " + sgn$(q.sp) : "");
      x.appendChild(t);
      if (b != null) { const bt = document.createElement("button"); const cf = armed.id === q.id && nowS() - armed.t < 3; bt.className = "sellbtn" + (cf ? " cf" : ""); bt.dataset.sell = q.id; bt.textContent = cf ? "Confirm sell" : "Sell"; x.appendChild(bt); }
      div.appendChild(x);
    }
    const sk = sparkBlock(q, "t", false);
    if (sk) { const w = document.createElement("div"); w.style.gridColumn = "1 / -1"; w.innerHTML = sk; div.appendChild(w); }
    const an = q.status === "open" ? AN.get(q.id) : null;
    if (an) { const x = document.createElement("div"); x.className = "tiny"; x.style.gridColumn = "1 / -1"; x.textContent = anText(an); div.appendChild(x); }
    el.appendChild(div);
  }
}

// ---------- Journal View ----------
function renderJournal() {
  const closedAll = A.pos.filter(q => q.status !== "open" && q.status !== "void" && q.pnl != null);
  const closed = closedAll.filter(q => !q.simulated); // headline excludes stale/model-quote sims
  const wins = closed.filter(q => q.pnl > 0), losses = closed.filter(q => q.pnl < 0);
  const totPnl = closed.reduce((s, q) => s + q.pnl, 0);
  const totFees = closed.reduce((s, q) => s + (q.fee || 0) + (q.exitFee || 0), 0);
  const grossPnl = totPnl + totFees;
  const grossWin = wins.reduce((s, q) => s + q.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, q) => s + q.pnl, 0));
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : grossWin > 0 ? "∞" : "—";
  const expectancy = closed.length ? totPnl / closed.length : 0;

  const events = [];
  for (const q of A.pos) {
    const basis = (q.cost || 0) + (q.fee || 0), t = q.t || q.close || 0;
    if (!t) continue;
    events.push([t, -basis]);
    if (q.status === "sold") events.push([q.ts || q.close || t, basis + (q.pnl || 0)]);
    else if (q.status === "won") events.push([q.close || q.ts || t, q.n]);
    else if (q.status === "lost") events.push([q.close || q.ts || t, 0]);
    else if (q.status === "void") events.push([q.close || q.ts || t, basis]);
  }
  events.sort((a, b) => a[0] - b[0]);
  const startEq = A.balance - events.reduce((s, e) => s + e[1], 0);
  let eq = startEq, peak = eq, maxDd = 0;
  const curve = [eq];
  for (const e of events) {
    eq += e[1]; curve.push(eq);
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
  }

  $("#jSubtitle").textContent = activeWallet.name + " · " + A.pos.length + " total positions";
  $("#jTotalPnl").textContent = sgn$(totPnl); $("#jTotalPnl").style.color = totPnl >= 0 ? "var(--up)" : "var(--dn)";
  $("#jWinRate").textContent = (wins.length + losses.length ? Math.round(wins.length / (wins.length + losses.length) * 100) : 0) + "%";
  $("#jProfitFactor").textContent = pf;
  $("#jExpectancy").textContent = sgn$(expectancy); $("#jExpectancy").style.color = expectancy >= 0 ? "var(--up)" : "var(--dn)";
  $("#jTotalFees").textContent = "-" + fmt$(totFees);
  $("#jDrawdown").textContent = maxDd > 0 ? "-" + fmt$(maxDd) : "$0.00";
  $("#jDrawdown").style.color = maxDd > 0 ? "var(--dn)" : "var(--txt)";
  $("#jEqChip").textContent = "Start " + fmt$(startEq, 0) + " → " + fmt$(A.balance);

  $("#jGrossPnl").textContent = sgn$(grossPnl); $("#jGrossPnl").style.color = grossPnl >= 0 ? "var(--up)" : "var(--dn)";
  $("#jFeeDrag").textContent = "-" + fmt$(totFees);
  $("#jNetPnl").textContent = sgn$(totPnl); $("#jNetPnl").style.color = totPnl >= 0 ? "var(--up)" : "var(--dn)";
  $("#jFeeRatio").textContent = Math.abs(grossPnl) > 0.01 ? Math.round((totFees / Math.abs(grossPnl)) * 100) + "%" : "—";

  const buckets = [
    {label: "> 10m left", test: s => s > 600},
    {label: "5–10m left", test: s => s > 300 && s <= 600},
    {label: "2–5m left", test: s => s > 120 && s <= 300},
    {label: "< 2m left", test: s => s <= 120}
  ];
  $("#jBuckets").innerHTML = buckets.map(b => {
    const xs = closed.filter(q => {
      const left = q.leftAtEntry != null ? q.leftAtEntry : (q.close && q.t ? q.close - q.t : null);
      return left != null && b.test(left);
    });
    const w = xs.filter(q => q.pnl > 0).length, l = xs.filter(q => q.pnl < 0).length;
    const net = xs.reduce((s, q) => s + q.pnl, 0);
    return '<tr><td>' + b.label + '</td><td class="r">' + xs.length + '</td><td class="r">' + (w + l ? Math.round(w / (w + l) * 100) + '%' : '—') + '</td><td class="r ' + (net >= 0 ? 'win' : 'lose') + '">' + (xs.length ? sgn$(net) : '—') + '</td></tr>';
  }).join("");

  drawEquityCurve(curve);
  $("#jBars").innerHTML = barsSvg(closed.slice(-30));

  const f = S.jFilter, sq = (S.jSearch || "").toLowerCase().trim();
  const list = A.pos.slice().reverse().filter(q => {
    if (f === "manual" && q.auto) return false;
    if (f === "auto" && !q.auto) return false;
    if ((f === "UP" || f === "DOWN") && q.side !== f) return false;
    if (f === "won" && !(q.status === "won" || (q.status === "sold" && q.pnl > 0))) return false;
    if (f === "lost" && !(q.status === "lost" || (q.status === "sold" && q.pnl < 0))) return false;
    if (f === "sold" && q.status !== "sold") return false;
    if (sq && !((q.note || "") + " " + (q.tags || "") + " " + q.side + " " + q.status).toLowerCase().includes(sq)) return false;
    return true;
  });

  const box = $("#jList");
  if (!list.length) { box.innerHTML = '<div class="empty">No trades match this filter.</div>'; return; }
  box.innerHTML = list.map(jCard).join("");
}

// ---------- mini graphs ----------
let lastPathAt = 0, lastPathSave = 0;
function samplePaths(m, now) {
  if (now - lastPathAt < 5) return;
  lastPathAt = now; let ch = false;
  for (const q of A.pos) {
    if (q.status !== "open" || q.close !== S.close) continue;
    const b = markC(q, m); if (b == null) continue;
    const p = q.path || (q.path = []), off = Math.round(now - q.t);
    if (!p.length || off - p[p.length - 1][0] >= 4) { p.push([off, b]); if (p.length > 200) p.shift(); ch = true; }
  }
  if (ch && now - lastPathSave > 15) { lastPathSave = now; save(); }
}
function tradePts(q) {
  const closed = q.status !== "open";
  const end = Math.max(closed ? ((q.status === "sold" && q.ts ? q.ts : q.close) - q.t) : (nowS() - q.t), 1);
  const pa = Array.isArray(q.path) ? q.path : [];
  const pts = [[0, sellPnl(q, q.c)]];
  for (const [o, b] of pa) if (o > 0 && o < end) pts.push([o, sellPnl(q, b)]);
  if (closed && q.pnl != null) pts.push([end, q.pnl]);
  else if (!closed && q._bb != null) pts.push([end, sellPnl(q, q._bb)]);
  return {pts, real: pa.length >= 2};
}
function sparkSvg(pts, dashed, uid) {
  const W = 200, H = 60, P = 5;
  const t1 = Math.max(1, ...pts.map((x) => x[0]));
  let lo = Math.min(0, ...pts.map((x) => x[1])), hi = Math.max(0, ...pts.map((x) => x[1]));
  if (hi - lo < 0.02) { hi += 0.5; lo -= 0.5; }
  const X = (t) => P + (t / t1) * (W - 2 * P), Y = (v) => P + (hi - v) / (hi - lo) * (H - 2 * P);
  const d = pts.map((x, i) => (i ? "L" : "M") + X(x[0]).toFixed(1) + " " + Y(x[1]).toFixed(1)).join(" ");
  const y0 = Y(0), last = pts[pts.length - 1];
  const area = d + " L" + X(last[0]).toFixed(1) + " " + y0.toFixed(1) + " L" + X(pts[0][0]).toFixed(1) + " " + y0.toFixed(1) + " Z";
  const lc = last[1] >= 0 ? "var(--up)" : "var(--dn)";
  return '<svg class="spark" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true"><defs>' +
    '<clipPath id="cu' + uid + '"><rect x="0" y="0" width="' + W + '" height="' + y0.toFixed(1) + '"/></clipPath>' +
    '<clipPath id="cd' + uid + '"><rect x="0" y="' + y0.toFixed(1) + '" width="' + W + '" height="' + (H - y0).toFixed(1) + '"/></clipPath></defs>' +
    '<path d="' + area + '" fill="var(--up)" opacity=".25" clip-path="url(#cu' + uid + ')"/>' +
    '<path d="' + area + '" fill="var(--dn)" opacity=".25" clip-path="url(#cd' + uid + ')"/>' +
    '<line x1="0" x2="' + W + '" y1="' + y0.toFixed(1) + '" y2="' + y0.toFixed(1) + '" stroke="var(--mut)" stroke-width="1" stroke-dasharray="3 3" opacity=".7" vector-effect="non-scaling-stroke"/>' +
    '<path d="' + d + '" fill="none" stroke="' + lc + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"' + (dashed ? ' stroke-dasharray="5 4"' : "") + ' vector-effect="non-scaling-stroke"/></svg>';
}
function sparkBlock(q, pre, withLabels) {
  const {pts, real} = tradePts(q);
  if (pts.length < 2) return "";
  let html = sparkSvg(pts, !real, pre + q.id);
  if (withLabels) {
    const best = Math.max(...pts.map((x) => x[1])), worst = Math.min(...pts.map((x) => x[1]));
    html += '<div class="sp-lab"><span>' + (real ? "Best " + sgn$(best) + " · Worst " + sgn$(worst) : "No price history (older trade)") + '</span><span>' + fmtLeft(pts[pts.length - 1][0]) + ' held</span></div>';
  }
  return html;
}
function barsSvg(xs) {
  if (!xs.length) return '<div class="empty">Close some trades to see them here.</div>';
  const W = 300, H = 64, mid = H / 2, mx = Math.max(0.5, ...xs.map((q) => Math.abs(q.pnl)));
  const bw = W / Math.max(xs.length, 30), gap = Math.min(2, bw * 0.25);
  let b = "";
  xs.forEach((q, i) => {
    const h = Math.max(1.5, Math.abs(q.pnl) / mx * (mid - 3)), x = i * bw + gap / 2;
    b += '<rect x="' + x.toFixed(1) + '" y="' + (q.pnl >= 0 ? mid - h : mid).toFixed(1) + '" width="' + (bw - gap).toFixed(1) + '" height="' + h.toFixed(1) + '" rx="1.5" fill="' + (q.pnl >= 0 ? "var(--up)" : "var(--dn)") + '"/>';
  });
  return '<svg class="jbars" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true">' + b +
    '<line x1="0" x2="' + W + '" y1="' + mid + '" y2="' + mid + '" stroke="var(--mut)" stroke-width="1" opacity=".6" vector-effect="non-scaling-stroke"/></svg>';
}
function jCard(q) {
  const isOpen = q.status === "open", isVoid = q.status === "void", closed = !isOpen && !isVoid;
  const basis = q.cost + (q.fee || 0), pnl = q.pnl != null ? q.pnl : null;
  const good = closed && pnl > 0, bad = closed && pnl < 0;
  const cls = isOpen ? "t-open" : good ? "t-win" : bad ? "t-lose" : "";
  const col = good ? "var(--up)" : bad ? "var(--dn)" : "var(--mut)";
  const big = isOpen ? "OPEN" : isVoid ? "VOID" : sgn$(pnl || 0);
  const ret = closed && basis > 0 ? (pnl >= 0 ? "+" : "") + (pnl / basis * 100).toFixed(0) + "% return" : isOpen ? "in play" : "refunded";
  const chipc = q.status === "won" ? "g" : q.status === "lost" ? "r" : q.status === "sold" ? (pnl > 0 ? "g" : pnl < 0 ? "r" : "a") : "a";
  const exit = q.status === "sold" ? q.sold : q.status === "won" ? 100 : q.status === "lost" ? 0 : isOpen && q._bb != null ? q._bb : null;
  let track = "";
  if (exit != null) {
    const lo = Math.min(q.c, exit), hi = Math.max(q.c, exit), fc = exit >= q.c ? "var(--up)" : "var(--dn)";
    track = '<div><div class="rtrack"><i class="fill" style="left:' + lo + '%;width:' + Math.max(hi - lo, 1) + '%;background:' + fc + '"></i>' +
      (q.goal != null ? '<u class="mk goal" style="left:' + q.goal + '%"></u>' : "") +
      '<u class="mk" style="left:' + q.c + '%"></u><u class="mk exit" style="left:' + exit + '%"></u></div>' +
      '<div class="rlab"><span>Bought ' + q.c + '¢</span><span>' + (isOpen ? "Now " : q.status === "sold" ? "Sold " : "Settled ") + exit + '¢</span></div></div>';
  }
  const prov = [];
  if (q.leftAtEntry != null) prov.push('<span class="chip">' + fmtLeft(q.leftAtEntry) + ' left</span>');
  if (q.kalshiFresh != null) prov.push('<span class="chip ' + (q.kalshiFresh ? "g" : "") + '">' + (q.kalshiFresh ? "Kalshi ✓" : "Model-only") + '</span>');
  if (q.simulated) prov.push('<span class="chip a">SIMULATED — stale/model quote, excluded from headline</span>');
  else if (q.fillMode === "realistic") prov.push('<span class="chip g">realistic fill</span>');
  else if (q.fillMode === "legacy") prov.push('<span class="chip a">legacy optimistic fill</span>');
  if (q.entryAsk != null) prov.push('<span class="chip">ask ' + q.entryAsk + '¢ · bid ' + q.entryBid +
    '¢ · spread ' + (q.entrySpread != null ? q.entrySpread : "—") + '¢ · quote ' +
    (q.quoteAgeS != null ? q.quoteAgeS + "s old" : "age n/a") +
    (q.slipC ? " · slip " + q.slipC + "¢" : "") +
    (q.leftover > 0.005 ? " · " + fmt$(q.leftover) + " unspent" : "") +
    (q.partial ? " · partial (depth)" : "") + '</span>');
  if (q.exitBid != null) prov.push('<span class="chip">exit bid ' + q.exitBid + '¢' +
    (q.exitSlip ? " − " + q.exitSlip + "¢ slip = " + q.sold + "¢" : "") + '</span>');
  if (q.whaleDir) prov.push('<span class="chip ' + (q.whaleDir === "UP" ? "g" : "r") + '">Whale ' + q.whaleDir + '</span>');
  if (Array.isArray(q.activePatterns) && q.activePatterns.length) prov.push('<span class="chip a">' + q.activePatterns.length + " pattern" + (q.activePatterns.length === 1 ? "" : "s") + '</span>');
  return '<div class="tcard ' + cls + '" data-jid="' + q.id + '">' +
    '<div class="tc-top"><div class="tc-id"><div class="row1"><span class="badge ' + (q.side === "UP" ? "up" : "dn") + '" style="margin:0">' + q.side + '</span>' +
    (q.auto ? '<span class="badge" style="background:#223142;color:var(--mut);margin:0">AUTO</span>' : "") +
    '<b>#' + q.id + ' · ' + q.n + ' × ' + q.c + '¢</b><span class="chip ' + chipc + '">' + q.status.toUpperCase() + '</span></div>' +
    '<span class="tiny">' + new Date(q.t * 1000).toLocaleString([], {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"}) + '</span></div>' +
    '<div class="tc-pl" style="color:' + col + '">' + big + '<small>' + ret + '</small></div></div>' +
    '<div>' + sparkBlock(q, "j", true) + '</div>' + track +
    '<div class="tiles"><div class="tile"><span>Paid</span><b>' + fmt$(basis) + '</b></div>' +
    '<div class="tile"><span>Fee</span><b>' + fmt$((q.fee || 0) + (q.exitFee || 0)) + '</b></div>' +
    '<div class="tile"><span>BTC target</span><b>' + fmt$(q.strike, 0) + '</b></div>' +
    '<div class="tile"><span>BTC final</span><b>' + (q.final ? fmt$(q.final, 0) : "—") + '</b></div></div>' +
    (prov.length ? '<div class="prov-row">' + prov.join("") + '</div>' : "") +
    '<div class="j-edit"><input class="field" data-jnote="' + q.id + '" value="' + escapeHtml(q.note || "") + '" placeholder="Trade note (why did you enter/exit?)">' +
    '<input class="field" data-jtags="' + q.id + '" value="' + escapeHtml(q.tags || "") + '" placeholder="Tags (e.g. scalp, teller, dip)"></div></div>';
}

function drawEquityCurve(curve) {
  const cv = $("#eqChart"); if (!cv) return;
  const w = cv.clientWidth || 300, h = cv.clientHeight || 220;
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const mut = cssv("--mut") || "#8593a3";
  const line = cssv("--line") || "#1c2733";
  const upC = cssv("--up") || "#2ee59d";
  const dnC = cssv("--dn") || "#ff5a5f";
  if (curve.length < 2) { g.fillStyle = mut; g.font = "13px system-ui"; g.fillText("Close trades to build your equity curve.", 14, h / 2); return; }
  const lo = Math.min(...curve), hi = Math.max(...curve), pad = Math.max((hi - lo) * 0.15, 5);
  const minY = lo - pad, maxY = hi + pad, L = 10, R = 64, T = 12, B = 16, PW = w - L - R, PH = h - T - B;
  const X = i => L + (i / (curve.length - 1)) * PW;
  const Y = v => T + ((maxY - v) / (maxY - minY)) * PH;
  g.strokeStyle = line; g.lineWidth = 1; g.font = "11px system-ui"; g.fillStyle = mut; g.textBaseline = "middle";
  for (let i = 0; i <= 3; i++) {
    const v = minY + (maxY - minY) * i / 3, y = Y(v);
    g.beginPath(); g.moveTo(L, y); g.lineTo(L + PW, y); g.stroke();
    g.fillText(fmt$(v, 0), L + PW + 6, y);
  }
  const col = curve[curve.length - 1] >= curve[0] ? upC : dnC;
  g.beginPath(); curve.forEach((v, i) => i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)));
  g.strokeStyle = col; g.lineWidth = 2.5; g.lineJoin = "round"; g.stroke();
}

$("#jFilters").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; S.jFilter = b.dataset.jf; try { localStorage.setItem("btc15_jfilter", S.jFilter); } catch (e) {} document.querySelectorAll("#jFilters button").forEach(x => x.classList.toggle("on", x === b)); renderJournal(); };
$("#jSearch").oninput = (e) => { S.jSearch = e.target.value; renderJournal(); };
try { const jf = localStorage.getItem("btc15_jfilter"); if (jf) { S.jFilter = jf; const jb = document.querySelector('#jFilters button[data-jf="' + jf + '"]'); if (jb) document.querySelectorAll("#jFilters button").forEach(x => x.classList.toggle("on", x === jb)); } } catch (e) {}
$("#jList").addEventListener("change", (e) => {
  const nId = e.target.dataset.jnote, tId = e.target.dataset.jtags;
  if (nId) { const q = A.pos.find(x => x.id === +nId); if (q) { q.note = e.target.value; save(); toast("Note saved"); } }
  if (tId) { const q = A.pos.find(x => x.id === +tId); if (q) { q.tags = e.target.value; save(); toast("Tags saved"); } }
});

// ---------- Plugins View ----------
const MOD_DEFS = [
  {key: "showCalls", ico: "🎯", name: "Call Maker", desc: "Monte Carlo win chance estimates blended with Kalshi quotes and hold vs scalp EV."},
  {key: "showTell", ico: "🧭", name: "Entry & Exit Teller", desc: "Real-time GO / WAIT / STAY OUT entry verdicts and open-position exit alerts."},
  {key: "showCoach", ico: "📘", name: "Trade Coach", desc: "Plain-English explanation of the current window, edge, and suggested plan."},
  {key: "showAI", ico: "🧠", name: "AI Prediction Advisor", desc: "Optional OpenAI-compatible model call for UP/DOWN/WAIT with confidence."},
  {key: "auto", ico: "🤖", name: "Auto Trader", desc: "Paper-trades Teller signals on pullbacks with cooldowns, caps, and self-calibration.", special: true},
  {key: "showPat", ico: "🕯️", name: "Pattern Recognizer", desc: "Detects 1-minute candle and classic chart patterns with backtested hit rates."},
  {key: "showBoard", ico: "🏆", name: "Pattern Scoreboard", desc: "Ranks patterns by Wilson safe win rate and tracks live graded performance."},
  {key: "showWhale", ico: "🐋", name: "Whale Watch", desc: "Monitors Coinbase match sweeps for large buy/sell bursts and grades follow-through."}
];
function renderDebug() {
  const box = $("#dbgBox"); if (!box) return;
  const now = nowS(), age = S.lastTickAt ? Math.max(0, Math.round(now - S.lastTickAt)) : null;
  const candleN = S.candles.filter((c) => c[0] + 60 <= now).length;
  const curF = PRED_HIST.find((f) => f.for === S.open), nextF = PRED && PRED.for === S.close ? PRED : PRED_HIST.find((f) => f.for === S.close);
  const graded = PRED_HIST.filter((f) => f.res && !f.partial).length;
  const rows = [
    ["Coinbase websocket", S.wsOk ? "up" : "down/reconnecting" + (DBG.wsErr ? " · " + DBG.wsErr : "")],
    ["Last ticker", age == null ? "never" : age + "s ago"],
    ["1-min candles", candleN + " closed · patterns need 60" + (DBG.candleErr ? " · error: " + DBG.candleErr : DBG.candleAt ? " · fetched " + Math.max(0, Math.round(now - DBG.candleAt)) + "s ago" : " · not fetched yet")],
    ["Trade prints (matches)", DBG.matchCount + " this session" + (DBG.lastMatchAt ? " · last " + Math.max(0, Math.round(now - DBG.lastMatchAt)) + "s ago" : " · none yet")],
    ["Kalshi support", kalshiMode() + " · " + (kFresh(now) ? "synced" : K.err || "offline") + " · panels do not wait on it in Optional/Off"],
    ["Forecast memory", WH2.rows.length + " saved windows · " + PRED_HIST.length + " preserved forecasts · " + graded + " graded"],
    ["Current-window forecast", curF ? (curF.partial ? "live remainder forecast preserved" : "pre-window forecast preserved") : "none yet"],
    ["Next-window forecast", nextF ? "preserved for " + fmtT(nextF.for) : "waiting for 8 saved windows"],
    ["Auto trader", ST.auto ? "ON" : "OFF"],
    ["Backdrop", (localStorage.getItem(BGKEY) || ST.bgUrl) ? "set · forced behind GUI" : "none"]
  ];
  let html = rows.map(([k, v]) => '<div class="dbg-row"><span>' + escapeHtml(k) + '</span><b>' + escapeHtml(v) + '</b></div>').join("");
  html += '<div class="tiny" style="margin-top:8px">' + (DBG.errors.length ? "Recent swallowed errors:<br>" + DBG.errors.map((e) => escapeHtml(fmtT(e.t) + " · " + e.where + ": " + e.msg)).join("<br>") : "No swallowed panel errors recorded this session.") + '</div>';
  box.innerHTML = html;
  const chip = $("#dbgChip");
  if (chip) {
    const bad = candleN < 60 || !S.wsOk || DBG.errors.length;
    chip.textContent = bad ? "check feeds" : "healthy";
    chip.className = "chip " + (bad ? "a" : "g");
  }
}

function bugText(id, max) { const el = $(id); return el ? String(el.textContent || "").replace(/\s+/g, " ").trim().slice(0, max || 300) : "(missing)"; }
function bugReportText() {
  const now = nowS(), candleN = S.candles.filter((c) => c[0] + 60 <= now).length;
  const curF = PRED_HIST.find((f) => f.for === S.open), nextF = PRED && PRED.for === S.close ? PRED : PRED_HIST.find((f) => f.for === S.close);
  const graded = PRED_HIST.filter((f) => f.res && !f.partial).length;
  const lines = [
    "BTC 15m Paper Trader bug report",
    "Generated: " + new Date().toISOString(),
    "URL: " + (location && location.href ? location.href : ""),
    "User agent: " + (navigator && navigator.userAgent ? navigator.userAgent : ""),
    "View: " + curView,
    "",
    "Window / price",
    "- BTC price: " + (S.price == null ? "none" : fmt$(S.price)),
    "- Strike: " + (S.strike == null ? "none" : fmt$(S.strike)) + " (" + (S.strikeSrc || "unknown source") + ")",
    "- Window open/close: " + (S.open ? fmtT(S.open) : "?") + " / " + (S.close ? fmtT(S.close) : "?") + " · seconds left: " + (S.close ? Math.max(0, Math.round(S.close - now)) : "?"),
    "- Header Kalshi: " + bugText("#ks", 80),
    "- BUY UP: " + bugText("#upc", 40) + " · disabled=" + !!($("#up") && $("#up").disabled),
    "- BUY DOWN: " + bugText("#dnc", 40) + " · disabled=" + !!($("#down") && $("#down").disabled),
    "- Buy note: " + bugText("#buyFeedNote", 300),
    "",
    "Feeds",
    "- Coinbase websocket: " + (S.wsOk ? "up" : "down/reconnecting") + (DBG.wsErr ? " · " + DBG.wsErr : ""),
    "- Last ticker: " + (S.lastTickAt ? Math.max(0, Math.round(now - S.lastTickAt)) + "s ago" : "never"),
    "- 1-min candles: " + candleN + " closed / 60 needed" + (DBG.candleErr ? " · error: " + DBG.candleErr : DBG.candleAt ? " · fetched " + Math.max(0, Math.round(now - DBG.candleAt)) + "s ago" : " · not fetched yet"),
    "- Trade prints (matches): " + DBG.matchCount + " this session" + (DBG.lastMatchAt ? " · last " + Math.max(0, Math.round(now - DBG.lastMatchAt)) + "s ago" : " · none yet"),
    "- Kalshi mode: " + kalshiMode(),
    "- Kalshi fresh: " + kFresh(now) + " · last sync: " + (K.at ? Math.max(0, Math.round(now - K.at)) + "s ago" : "never") + " · error: " + (K.err || "none"),
    "- Kalshi ticker: " + (K.m && K.m.ticker ? K.m.ticker : "none"),
    "",
    "Panels",
    "- Prediction: " + bugText("#predictionStatus", 500),
    "- Call Maker: " + bugText("#calls", 500),
    "- Teller sub: " + bugText("#tellSub", 200),
    "- Teller: " + bugText("#tell", 500),
    "- Pattern sub: " + bugText("#patSub", 300),
    "- Pattern: " + bugText("#pat", 500),
    "- Scoreboard sub: " + bugText("#boardSub", 300),
    "- Scoreboard: " + bugText("#board", 500),
    "- Whale sub: " + bugText("#whaleSub", 200),
    "- Whale: " + bugText("#whale", 500),
    "- Auto sub: " + bugText("#autoSub", 300),
    "- Auto toggle checked: " + !!($("#autoOn") && $("#autoOn").checked) + " · ST.auto=" + !!ST.auto,
    "",
    "Forecast memory",
    "- Saved windows: " + WH2.rows.length,
    "- Preserved forecasts: " + PRED_HIST.length + " · graded: " + graded,
    "- Current-window forecast: " + (curF ? (curF.partial ? "live remainder preserved" : "pre-window preserved") : "none"),
    "- Next-window forecast: " + (nextF ? "preserved for " + fmtT(nextF.for) : "none"),
    "",
    "Settings (safe subset)",
    "- kalshiMode=" + ST.kalshiMode + " · auto=" + !!ST.auto + " · autoMode=" + ST.autoMode + " · autoMax=" + ST.autoMax + " · minEdge=" + ST.minEdge,
    "- showCalls=" + !!ST.showCalls + " · showTell=" + !!ST.showTell + " · showPat=" + !!ST.showPat + " · showBoard=" + !!ST.showBoard + " · showWhale=" + !!ST.showWhale,
    "- backdrop set: " + !!((() => { try { return localStorage.getItem(BGKEY); } catch (e) { return ""; } })() || ST.bgUrl),
    "",
    "Recent swallowed errors",
    DBG.errors.length ? DBG.errors.map((e) => "- " + fmtT(e.t) + " · " + e.where + ": " + e.msg).join("\n") : "- none recorded this session",
    "",
    "Privacy note: no API keys, recorder token, webhook URL, or backdrop URL/data are included."
  ];
  return lines.join("\n");
}
function exportBugReport() {
  try {
    const text = bugReportText(), stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], {type: "text/plain"}));
    a.download = "btc15-bug-report-" + stamp + ".txt";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 1000);
    toast("Bug report exported");
  } catch (e) { logErr("bug-report-export", e); toast("Bug report export failed — try Copy"); }
}
async function copyBugReport() {
  const text = bugReportText();
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
    else {
      const ta = document.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); if (ta.select) ta.select(); if (document.execCommand) document.execCommand("copy"); ta.remove();
    }
    toast("Bug report copied");
  } catch (e) { logErr("bug-report-copy", e); toast("Copy failed — use Export bug report"); }
}
function updatePluginFeedStatus() {
  const age = nowS() - S.lastTickAt, live = S.wsOk && age < 5;
  $("#pgCbStatus").textContent = live ? "Connected (WS)" : S.cbErr ? "REST error" : "REST Fallback";
  $("#pgCbChip").textContent = live ? "live" : "poll"; $("#pgCbChip").className = "chip " + (live ? "g" : "a");
  $("#pgCbLat").textContent = S.cbErr ? "Error: " + S.cbErr : S.lastTickAt ? "Last tick: " + Math.max(0, Math.round(age)) + "s ago" : "Waiting…";
  const kf = kFresh(nowS()), kmode = kalshiMode();
  const modeSel = $("#pgKsMode"); if (modeSel && modeSel.value !== kmode) modeSel.value = kmode;
  $("#pgKsStatus").textContent = kf ? "Synced support feed (KXBTC15M)" :
    kmode === "off" ? "Off — Coinbase/model only" :
    kmode === "required" ? "Required but offline" + (K.err ? ": " + K.err : "") :
    "Optional support offline" + (K.err ? ": " + K.err : "") + " — app keeps running on Coinbase/model";
  $("#pgKsChip").textContent = kf ? "active" : kmode; $("#pgKsChip").className = "chip " + (kf ? "g" : kmode === "required" ? "r" : "a");
  $("#pgKsLat").textContent = kmode === "off" ? "Not fetching Kalshi" : K.at ? "Last sync: " + Math.max(0, Math.round(nowS() - K.at)) + "s ago" : "Never synced";
  renderDebug();
}
function renderPlugins() {
  updatePluginFeedStatus();
  $("#intHookState").textContent = hookState || (PROF.webhookUrl && PROF.webhookOn ? "Configured (local)" : "Not configured");
  $("#webhookUrl").value = PROF.webhookUrl || "";
  $("#webhookOn").checked = !!PROF.webhookOn;
  $("#pgModules").innerHTML = MOD_DEFS.map(m => {
    const on = !!ST[m.key];
    return '<div class="pg-card"><div class="pg-head"><div style="display:flex;gap:10px;align-items:center"><div class="pg-ico">' + m.ico + '</div><div><b>' + m.name + '</b><div class="tiny">' + (on ? "Enabled" : "Disabled") + '</div></div></div>' +
      '<input type="checkbox" class="sw" data-mod="' + m.key + '"' + (on ? ' checked' : '') + '></div>' +
      '<div class="pg-desc">' + m.desc + '</div></div>';
  }).join("");
}
$("#pgModules").addEventListener("change", (e) => {
  const k = e.target.dataset.mod; if (!k) return;
  ST[k] = e.target.checked; saveST();
  if (k === "auto") { syncAutoUI(); try { renderAuto(nowS()); } catch (e) { logErr("auto-card", e); } }
  if (k === "showCalls") $("#s_calls").checked = ST.showCalls;
  if (k === "showTell") $("#s_tell").checked = ST.showTell;
  if (k === "showPat") $("#s_pat").checked = ST.showPat;
  if (k === "showBoard") $("#s_board").checked = ST.showBoard;
  if (k === "showWhale") $("#s_wcard").checked = ST.showWhale;
  if (k === "showAuto") { const e = $("#s_showAuto"); if (e) e.checked = ST.showAuto; }
  if (k === "showCoach") { const e = $("#s_showCoach"); if (e) e.checked = ST.showCoach; }
  if (k === "showAI") { const e = $("#s_showAI"); if (e) e.checked = ST.showAI; }
  applySettings(); renderPlugins();
});
$("#pgCbReconnect").onclick = () => { if (ws) try { ws.close(); } catch (e) {} connect(); toast("Reconnecting Coinbase WS…"); };
if ($("#dbgRetry")) $("#dbgRetry").onclick = () => { loadCandles(); poll(); if (!kalshiOff()) loadKalshi(); if (!ws || ws.readyState > 1) connect(); toast("Retrying candles and feeds…"); setTimeout(renderDebug, 1200); };
if ($("#dbgClear")) $("#dbgClear").onclick = () => { DBG.errors = []; renderDebug(); toast("Error log cleared"); };
if ($("#dbgExport")) $("#dbgExport").onclick = exportBugReport;
if ($("#dbgCopy")) $("#dbgCopy").onclick = copyBugReport;
function setKalshiMode(mode) {
  ST.kalshiMode = ["optional", "required", "off"].includes(mode) ? mode : "optional";
  saveST();
  const a = $("#s_kalshiMode"), b = $("#pgKsMode");
  if (a) a.value = ST.kalshiMode;
  if (b) b.value = ST.kalshiMode;
  if (kalshiOff()) { K.ok = false; K.err = "Off"; }
  else loadKalshi();
  lastAn = 0; lastTell = 0; dirty = true;
  toast("Kalshi support feed: " + ST.kalshiMode);
}
$("#pgKsRefresh").onclick = () => { if (kalshiOff()) return toast("Kalshi support feed is off"); loadKalshi(); toast("Refreshing Kalshi support feed…"); };
if ($("#pgKsMode")) $("#pgKsMode").onchange = (e) => setKalshiMode(e.target.value);
$("#webhookSaveBtn").onclick = () => {
  const candidate = $("#webhookUrl").value.trim();
  if (candidate) { try { const u = new URL(candidate); if (u.protocol !== "https:") throw new Error("HTTPS required"); if (isPrivateHost(u.hostname)) throw new Error("Local/private hostname not allowed"); } catch(e) { return toast("Enter a valid external HTTPS webhook URL"); } }
  PROF.webhookUrl = candidate;
  PROF.webhookOn = $("#webhookOn").checked;
  saveProf(); $("#modalWebhook").classList.remove("open"); renderPlugins(); toast("Webhook settings saved locally");
};
$("#pgTestHookBtn").onclick = () => {
  if (!PROF.webhookUrl) return toast("Configure a webhook URL first");
  sendWebhook("Test payload from BTC 15m Paper Trader (Dry Run)", true);
};

// Auto trader intent journal: ST.auto alone could silently flip off
// (settings import / storage reset) with no trace. Journal records every
// explicit toggle + reason; a mismatch with no explicit off restores ON.
const AUTO_JOURNAL_KEY = "lp_auto_state_v1";
function autoStateJournal() {
  try { return JSON.parse(localStorage.getItem(AUTO_JOURNAL_KEY) || "null"); } catch (e) { return null; }
}
function autoJournalWrite(reason) {
  try { localStorage.setItem(AUTO_JOURNAL_KEY, JSON.stringify(
    {on: !!ST.auto, mode: ST.autoMode || "signal", at: nowS(), reason: reason || ""})); } catch (e) {}
}
(function autoRestoreCheck() {
  const j = autoStateJournal();
  if (j && j.on && !ST.auto) {
    ST.auto = true; if (j.mode) ST.autoMode = j.mode; saveST();
    autoJournalWrite("restored after silent reset");
    setTimeout(() => { try { toast("Auto trader restored ON (" + ST.autoMode + ") — it had turned off without you toggling it"); syncAutoUI(); } catch (e) {} }, 3000);
  } else if (!j && ST.auto) autoJournalWrite("was on at update");
})();

// ---------- Morning / away summary (v53, presence fix v54) ----------
function awaySummary(data, from, to) {
  data = data || {};
  const inW = (t) => t != null && +t > from && +t <= to;
  const wins = (data.windows || []).filter(w => w && inW(w.close));
  const withPath = wins.filter(w => { let p = w.path;
    if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = null; } }
    return Array.isArray(p) && p.filter(v => v != null && isFinite(+v)).length >= 12; });
  const expected = Math.max(0, Math.floor((to - from) / 900));
  const auto = (data.trades || []).filter(q => q && q.auto && q.status !== "open" &&
    q.status !== "void" && q.pnl != null && inW(q.close || q.ts || q.t));
  const lm = (data.local || []).filter(x => x && x.dirHit != null && inW(x.close));
  const ai = (data.ai || []).filter(x => x && x.graded && x.right != null && inW(x.windowClose || x.at));
  const pct = (rows, f) => rows.length ? Math.round(rows.filter(f).length / rows.length * 100) : null;
  return {from, to, hours: +((to - from) / 3600).toFixed(1),
    windows: wins.length, windowsWithPath: withPath.length,
    missingPaths: wins.length - withPath.length,
    gaps: Math.max(0, expected - wins.length), expected,
    autoTrades: auto.length, autoPnl: auto.reduce((s, q) => s + (+q.pnl || 0), 0),
    autoWins: auto.filter(q => +q.pnl > 0).length,
    localGraded: lm.length, localAcc: pct(lm, x => x.dirHit === 1),
    localGate: Math.min((data.local || []).filter(x => x && x.dirHit != null).length, 100),
    aiGraded: ai.length, aiAcc: pct(ai, x => !!x.right),
    trustThen: data.trustThen != null ? data.trustThen : null,
    trustNow: data.trustNow != null ? data.trustNow : null,
    recovered: data.recovered || 0,
    watchdog: (data.watchdog || []).filter(x => x && inW(x.at)),
    recorder: data.recorder || null, autoState: data.autoState || null};
}
window.__lpAwaySummary = awaySummary;
const AWAY_KEY = "lp_last_seen_v1", AWAY_SUM_KEY = "lp_away_summary_v1";
function awayRead(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } }
function awayLines(s) {
  const L = [];
  L.push(s.windows + " windows recorded (" + s.windowsWithPath + " with full price paths)" +
    (s.gaps ? " · " + s.gaps + " window(s) missing — recorder gap" : "") +
    (s.missingPaths ? " · " + s.missingPaths + " without full path" : ""));
  if (s.recovered) L.push("Recovered " + s.recovered + " window(s) from recorder ticks");
  if (s.recorder && s.recorder.enabled && !s.recorder.running)
    L.push("Recorder died" + (s.recorder.lastStopAt ? " at " + fmtT(s.recorder.lastStopAt) : "") +
      (s.recorder.lastStopReason ? " (" + s.recorder.lastStopReason + ")" : "") +
      " — watchdog will try to restart it");
  else if (s.recorder && s.recorder.ticksStored != null)
    L.push("Recorder: " + s.recorder.ticksStored + " ticks stored" +
      (s.recorder.pendingTicks ? " · " + s.recorder.pendingTicks + " still unmerged" : " · all merged"));
  L.push(s.autoTrades ? "Auto trader: " + s.autoTrades + " closed · " + s.autoWins +
    " wins · " + sgn$(s.autoPnl)
    : s.autoState && s.autoState.on
      ? "Auto trader: was ON (" + (s.autoState.mode || "signal") + ") but the app was suspended — no trades while away"
      : s.autoState && s.autoState.reason
        ? "Auto trader: off (" + s.autoState.reason + ")"
        : "Auto trader: no closed trades while away");
  L.push(s.localGraded ? "Local model: " + s.localGraded + " graded · " + s.localAcc +
    "% right · gate " + s.localGate + "/100" : "Local model: no new grades · gate " + s.localGate + "/100");
  L.push(s.aiGraded ? "AI: " + s.aiGraded + " calls graded · " + s.aiAcc + "% right"
    : "AI: no calls graded while away");
  if (s.watchdog && s.watchdog.length) {
    const crit = s.watchdog.filter(x => x.sev === "critical").length;
    L.push("Watchdog: " + s.watchdog.length + " issue(s) while away" +
      (crit ? " (" + crit + " critical)" : "") + " — latest: " +
      String(s.watchdog[s.watchdog.length - 1].msg || "").slice(0, 90));
  } else L.push("Watchdog: no issues cached while away");
  if (s.trustThen != null && s.trustNow != null)
    L.push("Forecast trust " + Math.round(s.trustThen * 100) + "% → " + Math.round(s.trustNow * 100) + "%");
  return L;
}
function showAwaySummary(s) {
  let el = document.getElementById("awaySummary");
  if (!el) {
    el = document.createElement("div"); el.id = "awaySummary"; el.className = "card";
    el.style.cssText = "position:fixed;left:12px;right:12px;bottom:76px;z-index:60;max-width:560px;margin:0 auto;box-shadow:0 8px 32px rgba(0,0,0,.45)";
    document.body.appendChild(el);
  }
  el.innerHTML = '<div class="sec-h"><div><div class="sec-t">While you were away (' +
    s.hours + 'h)</div><div class="sec-s">Morning summary</div></div>' +
    '<button type="button" class="btn-sec" id="awayDismiss">Dismiss</button></div>' +
    awayLines(s).map(l => '<div class="tiny" style="line-height:1.7">• ' + escapeHtml(l) + '</div>').join("");
  el.hidden = false;
  el.querySelector("#awayDismiss").onclick = () => {
    el.hidden = true;
    try { const cur = awayRead(AWAY_SUM_KEY) || {};
      cur.dismissedFor = s.from; localStorage.setItem(AWAY_SUM_KEY, JSON.stringify(cur)); } catch (e) {}
  };
}
let awayCheckBusy = false;
async function awayCheck() {
  if (awayCheckBusy) return;
  awayCheckBusy = true;
  try {
    const now = nowS(), prev = awayRead(AWAY_KEY);
    if (prev && prev.t && now - prev.t >= 4 * 3600) {
      const stored = awayRead(AWAY_SUM_KEY) || {};
      if (stored.dismissedFor !== prev.t) {
        // Merge native recorder ticks BEFORE counting (v1.7 summary said
        // 0 windows while 1,876 ticks sat unmerged on disk).
        let mergeOut = null;
        try { if (window.__lpWaitNativeMerge) mergeOut = await window.__lpWaitNativeMerge(8000); } catch (e) {}
        let recorder = null;
        try { const nb = window.__lpNative; if (nb && nb.recorder) recorder = nb.recorder; } catch (e) {}
        let local = [];
        try { if (window.__lpLocalModel) local = window.__lpLocalModel.exportData(); } catch (e) {}
        let trustNow = null;
        try { const c = calib(); trustNow = c && c.n ? c.trust : null; } catch (e) {}
        let wdLog = [];
        try { wdLog = JSON.parse(localStorage.getItem("lp_watchdog_log_v1") || "[]"); } catch (e) {}
        const s = awaySummary({windows: WH2.rows, trades: A.pos, local, ai: AI_MEM, watchdog: wdLog,
          trustThen: prev.trust, trustNow,
          recovered: mergeOut ? (mergeOut.recovered || mergeOut.recoveredWindows || 0) : 0,
          recorder, autoState: (typeof autoStateJournal === "function" ? autoStateJournal() : null)}, prev.t, nowS());
        try { localStorage.setItem(AWAY_SUM_KEY,
          JSON.stringify(Object.assign({}, stored, {summary: s}))); } catch (e) {}
        showAwaySummary(s);
      }
    }
    awayTouch();
  } catch (e) {} finally { awayCheckBusy = false; }
}
function awayTouch() {
  try {
    let trust = null;
    try { const c = calib(); trust = c && c.n ? c.trust : null; } catch (e) {}
    localStorage.setItem(AWAY_KEY, JSON.stringify({t: nowS(), trust}));
  } catch (e) {}
}
// v54: last-seen means last user presence, NOT app uptime. There is
// deliberately no interval heartbeat: JS timers can keep running while the
// user is away (screen left on, or the WebView kept alive by the foreground
// recorder service), and a per-minute touch kept prev.t forever fresh, so
// the 4h+ summary never triggered and trustThen was overwritten every
// minute. Presence is stamped only by: the load/return gap check itself,
// hide/pagehide (when they left), and real interaction (throttled below),
// so returning to a screen-on unattended tablet and tapping triggers the
// summary, while continuous use keeps gaps small and never false-triggers.
let awayLastInteract = 0;
function awayInteract() {
  const now = nowS();
  if (now - awayLastInteract < 60) return; // throttle: at most 1 check/min
  awayLastInteract = now;
  awayCheck(); // gap check against the old prev first, then touches last-seen
}
setTimeout(awayCheck, 2500);
document.addEventListener("pointerdown", awayInteract, {passive: true});
document.addEventListener("keydown", awayInteract, {passive: true});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) awayTouch(); else awayCheck();
});
window.addEventListener("pagehide", awayTouch);

// ---------- Account performance summary (v53) ----------
// Pure aggregation over existing records only; no invented numbers.
function perfRangeCut(range, now) {
  const d = new Date(now * 1000); d.setHours(0, 0, 0, 0);
  if (range === "today") return d.getTime() / 1000;
  if (range === "7d") return now - 7 * 86400;
  if (range === "30d") return now - 30 * 86400;
  return 0; // all / last100 handled by slicing
}
function perfSummary(data, range, now) {
  data = data || {}; range = range || "30d"; now = now || Math.floor(Date.now() / 1000);
  const cut = perfRangeCut(range, now);
  const inR = (t) => t != null && isFinite(+t) && +t >= cut;
  const last100 = (rows, tOf) => range === "last100"
    ? rows.slice().sort((a, b) => tOf(a) - tOf(b)).slice(-100) : rows;
  const trades = last100((data.trades || []).filter(q => q && q.status !== "open" &&
    q.status !== "void" && q.pnl != null && inR(q.close || q.ts || q.t)),
    q => +(q.close || q.ts || q.t));
  const fc = last100((data.forecast || []).filter(x => x && inR(x.t)), x => +x.t);
  const ai = last100((data.ai || []).filter(x => x && x.graded && x.right != null &&
    inR(x.windowClose || x.at)), x => +(x.windowClose || x.at));
  const lm = last100((data.local || []).filter(x => x && x.dirHit != null && inR(x.close)),
    x => +x.close);
  const sys = (name, rows, rightOf, extra) => {
    const n = rows.length, right = rows.filter(rightOf).length;
    return Object.assign({name, n, right, wrong: n - right,
      acc: n ? right / n : null, thin: n < 5}, extra || {});
  };
  const split = (rows, sideOf, rightOf) => ["UP", "DOWN"].map(sd => {
    const r = rows.filter(x => sideOf(x) === sd);
    return {side: sd, n: r.length, acc: r.length ? r.filter(rightOf).length / r.length : null};
  });
  const buckets = (rows, confOf, rightOf) => [[50, 60], [60, 70], [70, 101]].map(([lo, hi]) => {
    const r = rows.filter(x => { const c = confOf(x); return c != null && c >= lo && c < hi; });
    return {label: lo + "–" + (hi > 100 ? "100" : hi) + "%", n: r.length,
      acc: r.length ? r.filter(rightOf).length / r.length : null};
  });
  const headline = trades.filter(q => !q.simulated);
  const fillSplit = {
    realistic: {n: headline.filter(q => q.fillMode === "realistic").length,
      pnl: headline.filter(q => q.fillMode === "realistic").reduce((s2, q) => s2 + (+q.pnl || 0), 0)},
    legacy: {n: headline.filter(q => q.fillMode !== "realistic").length,
      pnl: headline.filter(q => q.fillMode !== "realistic").reduce((s2, q) => s2 + (+q.pnl || 0), 0)},
    simulated: {n: trades.filter(q => q.simulated).length,
      pnl: trades.filter(q => q.simulated).reduce((s2, q) => s2 + (+q.pnl || 0), 0)}};
  const auto = headline.filter(q => q.auto), manual = headline.filter(q => !q.auto);
  const pnlOf = (rows) => rows.reduce((s, q) => s + (+q.pnl || 0), 0);
  const pat = data.patterns || {w: 0, l: 0};
  const systems = [
    sys("Forecast direction", fc, x => x.dir === 1 || x.dir === true,
      {avgErr: fc.length ? fc.reduce((s, x) => s + Math.abs(+x.mae || 0), 0) / fc.length * 100 : null, errUnit: "% path"}),
    sys("Local model", lm, x => x.dirHit === 1,
      {split: split(lm, x => x.openPred && x.openPred.pUp >= 0.5 ? "UP" : "DOWN", x => x.dirHit === 1),
       buckets: buckets(lm, x => x.openPred ? Math.max(x.openPred.pUp, 1 - x.openPred.pUp) * 100 : null, x => x.dirHit === 1),
       avgErr: lm.filter(x => x.endErr != null).length
         ? lm.filter(x => x.endErr != null).reduce((s, x) => s + Math.abs(+x.endErr), 0) /
           lm.filter(x => x.endErr != null).length : null, errUnit: "$ end"}),
    sys("AI calls", ai, x => !!x.right,
      {split: split(ai, x => x.call, x => !!x.right),
       buckets: buckets(ai, x => x.confidence != null ? +x.confidence : null, x => !!x.right),
       avgErr: ai.filter(x => x.endErrPct != null).length
         ? ai.filter(x => x.endErrPct != null).reduce((s, x) => s + Math.abs(+x.endErrPct), 0) /
           ai.filter(x => x.endErrPct != null).length : null, errUnit: "% end"}),
    sys("Auto trader", auto, q => +q.pnl > 0, {pnl: pnlOf(auto)}),
    sys("Manual trades", manual, q => +q.pnl > 0, {pnl: pnlOf(manual)}),
    {name: "Patterns (lifetime)", n: (pat.w || 0) + (pat.l || 0), right: pat.w || 0,
     wrong: pat.l || 0, acc: (pat.w + pat.l) ? pat.w / (pat.w + pat.l) : null,
     thin: (pat.w + pat.l) < 5, lifetime: true},
  ];
  let cum = 0;
  const curve = headline.slice().sort((a, b) => (+(a.close || a.ts || a.t)) - (+(b.close || b.ts || b.t)))
    .map(q => ({t: +(q.close || q.ts || q.t), pnl: +q.pnl, cum: (cum += +q.pnl)}));
  const ranked = systems.filter(s => !s.lifetime && s.n >= 5 && s.acc != null)
    .slice().sort((a, b) => b.acc - a.acc);
  let streak = 0, streakKind = null;
  for (let i = curve.length - 1; i >= 0; i--) {
    const k = curve[i].pnl > 0 ? "W" : curve[i].pnl < 0 ? "L" : null;
    if (!k) break;
    if (!streakKind) streakKind = k;
    if (k !== streakKind) break;
    streak++;
  }
  return {range, systems, curve, fillSplit, totalPnl: pnlOf(headline), trades: headline.length,
    best: ranked[0] || null, worst: ranked.length > 1 ? ranked[ranked.length - 1] : null,
    biggestWin: headline.length ? Math.max.apply(null, headline.map(q => +q.pnl)) : null,
    biggestLoss: headline.length ? Math.min.apply(null, headline.map(q => +q.pnl)) : null,
    streak, streakKind};
}
window.__lpPerfSummary = perfSummary;
function renderPerfSummary() {
  const host = $("#perfSummary"); if (!host) return;
  const range = ["today", "7d", "30d", "all", "last100"].includes(ST.perfRange) ? ST.perfRange : "30d";
  let local = [];
  try { if (window.__lpLocalModel) local = window.__lpLocalModel.exportData(); } catch (e) {}
  const pat = Object.values(PB.stats || {}).reduce((a, s) => ({w: a.w + (s.w || 0), l: a.l + (s.l || 0)}), {w: 0, l: 0});
  const s = perfSummary({trades: A.pos, forecast: PRED_SCORES, ai: AI_MEM, local, patterns: pat},
    range, nowS());
  const ranges = [["today", "Today"], ["7d", "7 days"], ["30d", "30 days"], ["all", "All"], ["last100", "Last 100"]];
  let graph = '<div class="tiny">No closed trades in this range yet — P/L graph appears after trades settle.</div>';
  if (s.curve.length) {
    const W = 640, H = 150, vals = s.curve.map(p => p.cum).concat([0]);
    const lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), span = (hi - lo) || 1;
    const X = (i) => s.curve.length === 1 ? W / 2 : 8 + i / (s.curve.length - 1) * (W - 16);
    const Y = (v) => 8 + (hi - v) / span * (H - 24);
    const pts = s.curve.map((p, i) => X(i).toFixed(1) + "," + Y(p.cum).toFixed(1)).join(" ");
    graph = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block" role="img" aria-label="Cumulative paper P/L">' +
      '<line x1="8" x2="' + (W - 8) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" stroke="var(--mut,#8593a3)" stroke-dasharray="4 4"/>' +
      '<polyline fill="none" stroke="' + (s.totalPnl >= 0 ? "var(--up,#2ee59d)" : "var(--dn,#ff5a5f)") +
      '" stroke-width="2.5" points="' + pts + '"/>' +
      '<text x="10" y="16" fill="var(--mut,#8593a3)" font-size="12">cum P/L ' + sgn$(s.totalPnl) +
      ' · ' + s.trades + ' closed</text></svg>';
  }
  const pct = (v) => v == null ? "—" : Math.round(v * 100) + "%";
  const rows = s.systems.map(x => {
    const bar = x.acc == null ? "" :
      '<div style="height:6px;border-radius:3px;background:var(--dn,#ff5a5f);overflow:hidden;margin-top:3px">' +
      '<div style="height:100%;width:' + Math.round(x.acc * 100) + '%;background:var(--up,#2ee59d)"></div></div>';
    let det = "";
    if (x.split) det += x.split.map(u => u.side + " " + pct(u.acc) + " (n=" + u.n + ")").join(" · ");
    if (x.buckets && x.buckets.some(b => b.n))
      det += (det ? "<br>" : "") + "conf " + x.buckets.map(b => b.label + ": " + pct(b.acc) + " (n=" + b.n + ")").join(" · ");
    return '<div style="padding:7px 0;border-top:1px solid var(--border,#223)">' +
      '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><b>' + x.name + '</b><span>' +
      (x.n ? pct(x.acc) + " right · " + x.right + "✓ / " + x.wrong + "✗ (n=" + x.n + ")" +
        (x.thin ? " · not enough data yet" : "") : "not enough data yet (n=0)") +
      (x.pnl != null && x.n ? " · " + sgn$(x.pnl) : "") +
      (x.avgErr != null ? " · avg err " + x.avgErr.toFixed(2) + x.errUnit : "") +
      '</span></div>' + bar + (det ? '<div class="tiny">' + det + '</div>' : "") + '</div>';
  }).join("");
  const callouts = [
    s.best ? "Best: " + s.best.name + " " + pct(s.best.acc) + " (n=" + s.best.n + ")" : null,
    s.worst ? "Worst: " + s.worst.name + " " + pct(s.worst.acc) + " (n=" + s.worst.n + ")" : null,
    s.biggestWin != null ? "Biggest win " + sgn$(s.biggestWin) : null,
    s.biggestLoss != null && s.biggestLoss < 0 ? "Biggest loss " + sgn$(s.biggestLoss) : null,
    s.streak ? "Streak: " + s.streak + s.streakKind : null,
  ].filter(Boolean).join(" · ");
  host.innerHTML =
    '<div class="sec-h"><div><div class="sec-t">Performance summary</div>' +
    '<div class="sec-s">What was right, what was wrong — from your recorded data only</div></div></div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0">' +
    ranges.map(([v, l]) => '<button type="button" class="chip' + (v === range ? " on" : "") +
      '" data-perf-range="' + v + '" aria-pressed="' + (v === range) + '">' + l + '</button>').join("") + '</div>' +
    graph + (s.fillSplit ? '<div class="tiny" style="margin:4px 0">Realistic paper: ' +
      s.fillSplit.realistic.n + ' trades ' + sgn$(s.fillSplit.realistic.pnl) +
      ' · Legacy (optimistic fills): ' + s.fillSplit.legacy.n + ' trades ' + sgn$(s.fillSplit.legacy.pnl) +
      (s.fillSplit.simulated.n ? ' · Simulated stale/model-quote (excluded): ' +
        s.fillSplit.simulated.n + ' trades ' + sgn$(s.fillSplit.simulated.pnl) : "") + '</div>' : "") +
    (callouts ? '<div class="tiny" style="margin:4px 0">' + callouts + '</div>' : "") +
    '<details open><summary class="tiny" style="cursor:pointer">Right / wrong by system</summary>' + rows + '</details>' +
    (() => { const st = awayRead(AWAY_SUM_KEY);
      return st && st.summary ? '<details style="margin-top:8px"><summary class="tiny" style="cursor:pointer">Last away summary (' +
        st.summary.hours + 'h)</summary>' +
        awayLines(st.summary).map(l => '<div class="tiny" style="line-height:1.7">• ' + escapeHtml(l) + '</div>').join("") +
        '</details>' : ""; })();
  host.querySelectorAll("[data-perf-range]").forEach(b => b.onclick = () => {
    ST.perfRange = b.dataset.perfRange; saveST(); renderPerfSummary();
  });
}

// ---------- Account & Multi-Wallet View ----------
function renderAccount() {
  const initials = (PROF.name || "TR").trim().split(/\s+/).map(s => s[0]).join("").slice(0, 2).toUpperCase() || "TR";
  $("#accAvatar").textContent = initials;
  $("#accName").textContent = PROF.name || "Solo Trader";
  $("#accNameInput").value = PROF.name || "";
  $("#accHandle").textContent = "Local-only workspace · schemaVersion " + (W.schemaVersion || SCHEMA_VERSION);
  $("#accTheme").value = ST.theme || "midnight";
  try { renderPerfSummary(); } catch (e) {}

  $("#walletList").innerHTML = W.list.map(w => {
    const isAct = w.id === activeWallet.id;
    return '<div class="wallet-card' + (isAct ? ' active' : '') + '">' +
      '<div><b>' + escapeHtml(w.name) + '</b><div class="tiny">' + fmt$(w.data.balance) + ' · ' + w.data.pos.length + ' trades</div></div>' +
      (isAct ? '<span class="chip g">Active</span>' : '<button class="btn-sec" data-switch-wallet="' + w.id + '" style="padding:5px 10px;font-size:12px">Switch</button>') +
      '</div>';
  }).join("");
}
$("#accNameInput").onchange = (e) => { PROF.name = e.target.value.trim() || "Solo Trader"; saveProf(); renderAccount(); toast("Profile name updated"); };
$("#accTheme").onchange = (e) => { ST.theme = e.target.value; $("#s_theme").value = ST.theme; saveST(); applyVisualSettings(); };
$("#walletList").addEventListener("click", (e) => {
  const id = e.target.dataset.switchWallet; if (!id) return;
  const next = W.list.find(x => x.id === id); if (!next) return;
  W.activeId = id; activeWallet = next; A = activeWallet.data;
  try { localStorage.setItem(WKEY, JSON.stringify(W)); } catch (e) {}
  $("#fee").checked = A.fee !== false;
  dirty = true; renderAccount(); renderLists(); renderJournal(); toast("Switched to " + activeWallet.name);
});
$("#createWalletBtn").onclick = () => {
  const name = "Wallet " + (W.list.length + 1);
  const nw = {id: "w_" + Date.now(), name, data: {balance: ST.startBal || START, pos: [], nid: 1}};
  W.list.push(nw); W.activeId = nw.id; activeWallet = nw; A = nw.data;
  $("#fee").checked = A.fee !== false;
  save(); renderAccount(); renderLists(); renderJournal(); toast("Created " + name);
};

function csvCell(v) {
  let s = String(v == null ? "" : v);
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function exportCsv() {
  const rows = [["id", "time", "side", "contracts", "entry_cents", "cost", "fee", "status", "sold_cents", "pnl", "target", "final", "auto", "left_at_entry", "kalshi_fresh", "whale_dir", "note", "tags"]];
  for (const q of A.pos) rows.push([q.id, new Date(q.t * 1000).toISOString(), q.side, q.n, q.c, q.cost.toFixed(2), q.fee.toFixed(2), q.status, q.sold != null ? q.sold : "", q.pnl != null ? q.pnl.toFixed(2) : "", q.strike != null ? q.strike.toFixed(2) : "", q.final != null ? q.final.toFixed(2) : "", q.auto ? 1 : 0, q.leftAtEntry != null ? q.leftAtEntry : "", q.kalshiFresh != null ? (q.kalshiFresh ? 1 : 0) : "", q.whaleDir || "", q.note || "", q.tags || ""]);
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([rows.map((r) => r.map(csvCell).join(",")).join("\n")], {type: "text/csv"})); a.download = "btc15-" + activeWallet.id + "-trades.csv"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000); toast("Exported " + A.pos.length + " trades");
}
$("#jExportBtn").onclick = exportCsv;
$("#accExportCsv").onclick = exportCsv;
$("#accExportJson").onclick = () => {
  const safeProfile = Object.assign({}, PROF, {webhookUrl: "", webhookOn: false, aiApiKey: "", aiEndpoint: ""});
  const payload = {schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), profile: safeProfile, settings: ST, wallets: W, aiMemory: AI_MEM, localModel: (window.__lpLocalModel ? window.__lpLocalModel.exportData() : [])};
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], {type: "application/json"})); a.download = "btc15-suite-backup.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000); toast("Exported JSON backup");
};
$("#accImportJsonBtn").onclick = () => $("#accImportFile").click();
$("#accImportFile").onchange = (e) => {
  const file = e.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const validWallets = data && data.wallets && Array.isArray(data.wallets.list) && data.wallets.list.length > 0 && data.wallets.list.length <= 30 && data.wallets.list.every(w => w && typeof w.id === "string" && w.id.length <= 80 && typeof w.name === "string" && w.data && Number.isFinite(+w.data.balance) && Array.isArray(w.data.pos) && w.data.pos.length <= 10000);
      const validActive = validWallets && data.wallets.list.some(w => w.id === data.wallets.activeId);
      if (validActive) {
        const nextW = JSON.parse(JSON.stringify(data.wallets));
        nextW.list.forEach(w => { w.data.balance = clamp(+w.data.balance, 0, 100000000); w.data.nid = Math.max(1, parseInt(w.data.nid,10)||1); w.data.pos = w.data.pos.filter(q => q && Number.isFinite(+q.t) && (q.side === "UP" || q.side === "DOWN") && Number.isFinite(+q.n) && +q.n >= 0 && +q.n <= 1000000); });
        W = nextW; W.schemaVersion = SCHEMA_VERSION; activeWallet = W.list.find(x => x.id === W.activeId); A = activeWallet.data;
        if (data.profile && typeof data.profile === "object") {
          const pf = Object.assign({}, data.profile);
          if (pf.aiApiKey) toast("Warning: AI API key detected in imported profile — keys are stored in localStorage; do not share this backup publicly");
          PROF = Object.assign(PROF, {name:String(pf.name||PROF.name).slice(0,80)}); saveProf(); }
        if (data.settings && typeof data.settings === "object" && !Array.isArray(data.settings)) { const safeSettings = {}; Object.keys(data.settings).slice(0,300).forEach(k => { if (!k.startsWith("_") && Object.prototype.hasOwnProperty.call(ST, k) && typeof data.settings[k] === typeof ST[k]) safeSettings[k] = data.settings[k]; }); Object.assign(ST, safeSettings); [["localModel","localModelExplicit"],["localModelOverlay","localModelOverlayExplicit"],["aiBlendPath","aiBlendPathExplicit"]].forEach(([k,m])=>{ if (!ST[m]) ST[k]=true; }); saveST(); applySettings(); }
        $("#fee").checked = A.fee !== false;
        if (Array.isArray(data.aiMemory)) { try { window.__lpAiMemoryImport(data.aiMemory); } catch (e) {} }
        if (Array.isArray(data.localModel) && window.__lpLocalModel) { try { window.__lpLocalModel.importData(data.localModel); } catch (e) {} }
        save(); dirty = true; renderAccount(); renderLists(); renderJournal(); toast("Workspace backup imported safely!");
      } else toast("Invalid backup: wallet structure or values failed validation");
    } catch (err) { toast("Could not parse JSON backup"); }
  };
  reader.readAsText(file);
  e.target.value = "";
};
$("#accResetWallet").onclick = () => {
  if (confirm("Reset " + activeWallet.name + " to " + fmt$(ST.startBal, 0) + " and clear all bets?")) {
    A = {balance: ST.startBal, pos: [], nid: 1}; $("#fee").checked = A.fee !== false;
    save(); dirty = true; renderAccount(); renderLists(); renderJournal(); toast("Wallet reset");
  }
};
$("#riskOverrideBtn").onclick = () => {
  if (ST.cooldownUntil && nowS() < ST.cooldownUntil) { ST.cooldownUntil = 0; saveST(); dirty = true; toast("Cooldown cleared"); }
  else toast("Adjust the limit in Trade \u2192 Settings \u2192 Risk guardrails");
};
// ---------- chart (canvas, 60fps) ----------
let yMin = null, yMax = null;
// Axis smoothing that never clips: expand instantly when the target range exceeds the
// current one (fast moves stay on-scale), shrink slowly so the chart doesn't jitter.
function fitAxis(curMin, curMax, tl, th) {
  if (curMin == null || curMax == null) return [tl, th];
  return [tl < curMin ? tl : curMin + (tl - curMin) * 0.12,
          th > curMax ? th : curMax + (th - curMax) * 0.12];
}
const V = {zoom: 1, pan: 0, yz: 1, cx: null, cy: null, snap: null, t0: 0, t1: 0, b1: 0, s0: 1, L: 6, PW: 1, T: 8, PH: 1};
function syncCzNow() { const b = $("#czNow"); if (b) b.hidden = !(Math.abs(V.pan) > 1 || V.zoom !== 1 || V.yz !== 1); }
function resetView() { V.zoom = 1; V.pan = 0; V.yz = 1; yMin = yMax = null; syncCzNow(); }
// ---------- prediction arrow + sawtooth readout (uses only the past price path) ----------
const AF = {key: "", cl: null, bt: null, saw: null};
function arrowCalc(cl, i) {
  if (i < 30) return null;
  let path = 0, ss = 0;
  for (let k = i - 29; k <= i; k++) { const d = cl[k] - cl[k - 1]; path += Math.abs(d); ss += d * d; }
  const sd1 = Math.sqrt(ss / 30); if (!(sd1 > 0)) return null;
  const er = path > 0 ? Math.abs(cl[i] - cl[i - 30]) / path : 0;   // 1 = straight trend, 0 = pure chop
  let mu = 0; for (let k = i - 19; k <= i; k++) mu += cl[k]; mu /= 20;
  let vv = 0; for (let k = i - 19; k <= i; k++) vv += (cl[k] - mu) ** 2;
  const sdv = Math.sqrt(vv / 20), z = sdv > 0 ? (cl[i] - mu) / sdv : 0;
  const mom = (cl[i] - cl[i - 5]) / (sd1 * Math.sqrt(5)), sharp = (cl[i] - cl[i - 3]) / (sd1 * Math.sqrt(3));
  const wt = clamp((er - 0.12) / 0.3, 0, 1);                        // trend weight; the rest is mean-reversion
  let ez = wt * 0.30 * clamp(mom, -2, 2) - (1 - wt) * 0.30 * clamp(z, -2.5, 2.5);
  const saw = (1 - wt) > 0.5 && Math.abs(sharp) >= 1.5;
  if (saw) ez -= Math.sign(sharp) * 0.2;
  return {sd1, er, wt, z, mom, sharp, saw, ez};
}
function arrowBacktest(cl, H) {
  let n = 0, hit = 0;
  for (let i = 30; i + H < cl.length; i++) {
    const r = arrowCalc(cl, i); if (!r || Math.abs(r.ez) < 0.1) continue;
    const mv = cl[i + H] - cl[i]; if (mv === 0) continue;
    n++; if ((mv > 0) === (r.ez > 0)) hit++;
  }
  return {n, hit: n ? hit / n : null};
}
function sawStats(cl) {
  const a = cl.slice(-61), m = a.length; if (m < 35) return null;
  let ss = 0; for (let k = 1; k < m; k++) ss += (a[k] - a[k - 1]) ** 2;
  const sd = Math.sqrt(ss / (m - 1)); if (!(sd > 0)) return null;
  let n = 0, b = 0, last = -9, lastDir = 0;
  for (let i = 3; i + 5 < m; i++) {
    const mv = a[i] - a[i - 3]; if (Math.abs(mv) < 1.5 * sd * Math.sqrt(3) || i - last < 3) continue;
    if (i - last < 8 && Math.sign(mv) !== lastDir) continue;   // that is the snap-back itself, not a new move
    last = i; lastDir = Math.sign(mv); n++;
    const seg = a.slice(i + 1, i + 6);
    if (mv < 0 ? Math.max(...seg) - a[i] >= 0.5 * -mv : a[i] - Math.min(...seg) >= 0.5 * mv) b++;
  }
  const t = a.slice(-31); let path = 0; for (let k = 1; k < t.length; k++) path += Math.abs(t[k] - t[k - 1]);
  const er = path > 0 ? Math.abs(t[t.length - 1] - t[0]) / path : 0;
  return {n, b, er, detected: n >= 3 && b / n >= 0.6 && er < 0.25};
}
function arrowForecast(now) {
  if (S.disp == null || S.close == null) return null;
  const cs = S.candles.filter((c) => c[0] + 60 <= now).slice(-300);
  const left = Math.max(S.close - now, 0);
  if (cs.length < 45 || left < 5) return null;
  const H = clamp(Math.ceil(left / 60), 1, 15), key = cs[cs.length - 1][0] + "|" + H + "|" + cs.length;
  if (AF.key !== key) { AF.key = key; AF.cl = cs.map((c) => c[2]); AF.bt = arrowBacktest(AF.cl, H); AF.saw = sawStats(AF.cl); }
  const live = AF.cl.slice(-40).concat([S.disp]), r = arrowCalc(live, live.length - 1); if (!r) return null;
  const tilt = clamp(ST.tilt != null ? +ST.tilt : 0.5, 0, 1);
  const lean = PS.res && PS.res.pUp != null ? (PS.res.pUp - 0.5) * 2 * tilt * 0.5 : 0;
  const ez = r.ez + lean, disp = ez * r.sd1 * Math.sqrt(Math.max(left / 60, 0.5));
  return {ez, disp, pred: S.disp + disp, conf: clamp(Math.abs(ez) / 0.45, 0, 1), r, bt: AF.bt, saw: AF.saw, left};
}
function drawArrow(g, AR, X, Y, now, L, T, PW, PH, upCol, dnCol) {
  const upD = AR.disp >= 0, c = upD ? CC("arrowUp", upCol) : CC("arrowDn", dnCol), conf = AR.conf;
  let x0 = X(now) + 22; const xEnd = Math.min(X(S.close), L + PW - 14), y0 = Y(S.disp);
  if (xEnd - x0 < 30) x0 = xEnd - 30;
  const y1 = clamp(Y(AR.pred), T + 12, T + PH - 12), ang = Math.atan2(y1 - y0, xEnd - x0), hs = (8 + 5 * conf) * (CC("arrowSize", 100) / 100);
  g.save(); g.beginPath(); g.rect(L, T, PW, PH); g.clip();
  g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = c; g.fillStyle = c;
  g.globalAlpha = (0.35 + 0.65 * conf) * 0.55; g.lineWidth = 2 + 2 * conf;
  g.beginPath(); g.moveTo(x0, y0); g.lineTo(xEnd - Math.cos(ang) * hs * 0.8, y1 - Math.sin(ang) * hs * 0.8); g.stroke();
  g.globalAlpha = 0.35 + 0.65 * conf;
  g.beginPath(); g.arc(x0, y0, 3, 0, 7); g.fill();
  g.beginPath(); g.moveTo(xEnd, y1);
  g.lineTo(xEnd - Math.cos(ang - 0.45) * hs * 1.5, y1 - Math.sin(ang - 0.45) * hs * 1.5);
  g.lineTo(xEnd - Math.cos(ang + 0.45) * hs * 1.5, y1 - Math.sin(ang + 0.45) * hs * 1.5);
  g.closePath(); g.fill();
  if (ST.arrowLabel) drawChartLabel(g, "Momentum arrow " + (upD ? "UP" : "DOWN") + " · strength " + Math.min(99, Math.round(conf * 100)) + "% (not win chance)", xEnd - 210, y1 - hs * 1.6 - 18, CC("arrowFontColor", c), L, PW, 30);
  g.restore();
}
const chartLabelMode = () => ST.chartLabels === "off" ? "off" : ST.chartLabels === "minimal" ? "minimal" : "full";
/* lp-label-pure:start — extracted verbatim by synthetic tests */
// Collision avoidance for chart labels: place by priority, clamp inside
// plot, stagger vertically in 18px steps until no overlap; low-priority
// labels hide when no slot fits instead of jumbling over important ones.
function lpPlaceLabels(labels, bounds) {
  const placed = [];
  const overlapArea = (a, b) => {
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return ox > 0 && oy > 0 ? ox * oy : 0;
  };
  const sorted = [...labels].sort((a, b) => (b.pri || 0) - (a.pri || 0));
  for (const lb of sorted) {
    const w = Math.min(lb.w, bounds.w - 4), h = lb.h || 16;
    const x = Math.max(bounds.x + 2, Math.min(lb.x, bounds.x + bounds.w - w - 2));
    const y0 = Math.max(bounds.y + 2, Math.min(lb.y, bounds.y + bounds.h - h - 2));
    let best = null, bestOverlap = Infinity;
    for (let step = 0; step <= 24; step++) {
      const dy = step === 0 ? 0 : Math.ceil(step / 2) * 18 * (step % 2 ? -1 : 1);
      const y = y0 + dy;
      if (y < bounds.y + 2 || y + h > bounds.y + bounds.h - 2) continue;
      const box = {x, y, w, h};
      const ov = placed.reduce((sum, q) => sum + overlapArea(box, q), 0);
      if (ov === 0) { best = box; bestOverlap = 0; break; }
      if (ov < bestOverlap) { bestOverlap = ov; best = box; }
    }
    if (!best || (bestOverlap > 0 && (lb.pri || 0) < 50)) {
      placed.push(Object.assign({}, lb, {x, y: y0, w, h, visible: false}));
    } else {
      placed.push(Object.assign({}, lb, best, {visible: true}));
    }
  }
  return placed;
}
/* lp-label-pure:end */
// Per-frame label queue: drawChartLabel collects, flushChartLabels places
// and paints once (after the main clip) so nothing overlaps.
let chartLabelQueue = null, chartLabelBounds = null;
function beginChartLabels(L, T, PW, PH) {
  chartLabelQueue = [];
  chartLabelBounds = {x: L, y: T, w: PW, h: PH};
}
function drawChartLabel(g, text, x, y, color, L, PW, pri) {
  if (chartLabelMode() === "off") return;
  if (chartLabelQueue) {
    chartLabelQueue.push({text, x, y, color, pri: pri == null ? 50 : pri});
    return;
  }
  g.save();
  g.font = "bold 10px system-ui"; g.textAlign = "left"; g.textBaseline = "top";
  const width = g.measureText(text).width + 10;
  const left = clamp(x, L + 2, L + PW - width - 2);
  g.fillStyle = "rgba(11,15,20,.82)"; g.fillRect(left, y, width, 16);
  g.fillStyle = color; g.fillText(text, left + 5, y + 3);
  g.restore();
}
function flushChartLabels(g) {
  if (!chartLabelQueue || !chartLabelBounds) return;
  const labels = chartLabelQueue, bounds = chartLabelBounds;
  chartLabelQueue = null; chartLabelBounds = null;
  if (chartLabelMode() === "off" || !labels.length) return;
  g.save();
  g.beginPath(); g.rect(bounds.x, bounds.y, bounds.w, bounds.h); g.clip();
  g.font = "bold 10px system-ui"; g.textAlign = "left"; g.textBaseline = "top";
  for (const lb of labels) lb.w = g.measureText(lb.text).width + 10, lb.h = 16;
  for (const lb of lpPlaceLabels(labels, bounds)) {
    if (!lb.visible) continue;
    g.fillStyle = "rgba(11,15,20,.82)"; g.fillRect(lb.x, lb.y, lb.w, 16);
    g.fillStyle = lb.color; g.fillText(lb.text, lb.x + 5, lb.y + 3);
  }
  g.restore();
}
function drawSawBadge(g, AR, L, T, PW, compact, forecastsVisible) {
  if (chartLabelMode() === "off") return;
  const sw = AR.saw, bt = AR.bt, parts = [];
  if (sw) parts.push(sw.detected ? "Sawtooth " + sw.b + "/" + sw.n : "No sawtooth");
  if (AR.r.saw) parts.push(AR.r.sharp < 0 ? "Bounce likely" : "Pullback likely");
  if (bt && bt.n >= 10) parts.push("Arrow right " + (bt.hit * 100).toFixed(0) + "% (" + bt.n + ")");
  if (!parts.length) return;
  // One compact legend line (low priority: hides rather than jumble).
  let txt = parts.join(" · ");
  const maxChars = Math.max(18, Math.floor(PW / 6.2));
  if (txt.length > maxChars) txt = txt.slice(0, maxChars - 1).trimEnd() + "…";
  drawChartLabel(g, txt, L + PW - txt.length * 6.2 - 16, T + 4, "#f7931a", L, PW, 20);
}
var lastDrawAt = 0;
function draw() {
  
// ---- Background paper trader UI (Worker cron + D1; paper only) ----
(function backgroundTraderUI() {
  const cb = $("#s_bgOn"), st = $("#s_bgStat"); if (!cb || !st) return;
  const tk = () => (localStorage.getItem("btc15_rec_token") || "").trim();
  const api = (path, o = {}) => fetch("/api/bg/" + path, Object.assign({headers:{Authorization:"Bearer "+tk(),"Content-Type":"application/json"}},o))
    .then(r => r.json().then(j => { if (!r.ok) throw new Error(j.error || window.__lpErr(r.status, "Background trader")); return j; }));
  const cfg = () => ({
    enabled: cb.checked, mode: ST.autoMode === "free" ? "free" : "signal",
    stake: parseFloat(($("#stake")||{}).value) || 10, stakePct: +ST.autoStakePct || 0,
    minEdge: +ST.minEdge || 4, minPw: +ST.autoMinPw || 55, maxPerWindow: +ST.autoMax || 3,
    maxOpen: +ST.maxOpenPos || 3, tradeCooldownOn: ST.tradeCooldownOn !== false,
    cooldownSec: +ST.autoCooldown || 45, activeTradeLimitOn: ST.activeTradeLimitOn !== false,
    minLeft: +ST.autoMinLeft || 90, dailyLossOn: !!ST.dailyLossOn, dailyLossLimit: +ST.dailyLossLimit || 40,
    lossStreakN: +ST.lossStreakN || 0, lossStreakMin: +ST.lossStreakMin || 15,
    startBalance: +ST.startBal || 1000, freeSide: ST.freeSide || "lean"
  });
  function show(x) {
    cb.checked = !!(x.config && x.config.enabled);
    const rec = x.record || {}, open = (x.open || []).length;
    st.textContent = (cb.checked ? "ON · checks every minute on Worker cron" : "Off") +
      " · balance $" + Number(x.state.balance || 0).toFixed(2) +
      " · open " + open + " · record " + (rec.w || 0) + "W-" + (rec.l || 0) + "L" +
      " · P&L $" + Number(rec.pnl || 0).toFixed(2) +
      (x.state.lastWhy ? " · last: " + x.state.lastWhy : "") +
      (x.state.lastRun ? " · ran " + new Date(x.state.lastRun * 1000).toLocaleTimeString() : "");
  }
  async function check() { if (!tk()) { st.textContent = "Set access token above first."; return; }
    if (!cb.checked && window.__lpNative && window.__lpNative.native && !cloudRecOn()) { st.textContent = "Background trader off — not polling Worker (local app mode)."; return; }
    try { show(await api("status")); } catch(e) { st.textContent = e.message; } }
  async function sync() {
    if (!tk()) return toast("Set access token first");
    if (cb.checked && ST.auto) toast("Background on — turn browser Auto Trader off to avoid double trading");
    try { show(await api("config", {method:"POST", body: JSON.stringify({config: cfg()})})); toast(cb.checked ? "Background trader on" : "Background trader off"); }
    catch(e) { st.textContent = e.message; }
  }
  cb.onchange = sync;
  if ($("#s_bgSync")) $("#s_bgSync").onclick = sync;
  if ($("#s_bgCheck")) $("#s_bgCheck").onclick = check;
  if ($("#s_bgReset")) $("#s_bgReset").onclick = async () => { if (!confirm("Reset background paper wallet and delete background trades?")) return; try { show(await api("reset", {method:"POST", body:"{}"})); } catch(e) { st.textContent = e.message; } };
  check();
})();



// Overnight health check data (read-only snapshot; no keys/tokens).
window.__lpHealthData = function () {
  const now = nowS();
  const lm = window.__lpLocalModel;
  let lmCur = null, lmGate = null;
  try { lmCur = lm && lm.current ? lm.current() : null; } catch (e) {}
  try { lmGate = lm && lm.gate ? lm.gate() : null; } catch (e) {}
  const predCur = PRED_HIST.find(f => +f.for === +S.open) || (PRED && +PRED.for === +S.open ? PRED : null);
  const predNext = PRED_HIST.find(f => +f.for === +S.close) || (PRED && +PRED.for === +S.close ? PRED : null);
  return {
    now,
    coinbase: {wsOk: !!S.wsOk, lastTickAgeS: S.lastTickAt ? Math.max(0, Math.round(now - S.lastTickAt)) : null,
               price: S.price, candles: (S.candles || []).length},
    kalshi: {ok: !!K.ok, ageS: K.at ? Math.max(0, Math.round(now - K.at)) : null,
             strike: S.strike, strikeSrc: S.strikeSrc, mode: kalshiMode(), err: K.err || ""},
    ai: {configured: !!(PROF.aiEndpoint && PROF.aiModel), on: !!PROF.aiOn, autoPoll: !!PROF.aiAutoPoll,
         model: PROF.aiModel || "", lastCall: AI.last ? AI.last.call : null,
         lastConf: AI.last ? AI.last.confidence : null,
         lastAgeS: AI.last && AI.last.at ? Math.max(0, Math.round(now - AI.last.at)) : null,
         err: AI.err || "", memory: (typeof AI_MEM !== "undefined" ? AI_MEM.length : 0)},
    windows: {count: (WH2.rows || []).length},
    localModel: {ready: !!(lm && lm.modelReady && lm.modelReady()), enabled: ST.localModel !== false,
                 hasPrediction: !!(lmCur && lmCur.pUp != null), graded: lmGate ? lmGate.n : 0,
                 gatePassed: !!(lmGate && lmGate.passed)},
    auto: {on: !!ST.auto, mode: ST.autoMode || "signal", aiGate: ST.autoAiMode || "off",
           mirrorReal: !!ST.kDemo, kill: window.__lpKillCache ? !!window.__lpKillCache.killed : null,
           dailyLossOn: !!ST.dailyLossOn, dailyLossLimit: +ST.dailyLossLimit || 0,
           todayPnl: todayRealizedPnl()},
    forecast: {current: !!predCur, next: !!predNext,
               savedLine: !!(predCur && Array.isArray(predCur.line) && predCur.line.length),
               stale: lpForecastStale(predCur, S.open, S.price),
               remainderEnd: (() => { const r = liveRemainderForecast();
                 return r && r.candles.length ? r.candles[r.candles.length-1].c : null; })(),
               price: S.price, open: S.open, close: S.close},
    chart: window.__lpChartStats || null,
    autoIntent: (() => { try { return typeof autoStateJournal === "function" ? autoStateJournal() : null; } catch (e) { return null; } })(),
    cloudRec: {on: cloudRecOn()},
    kalshiApi: (() => { let last = null; try { last = JSON.parse(localStorage.getItem("lp_klive_check") || "null"); } catch (e) {}
      return {mirror: !!ST.kDemo, link: !!ST.kLinkBal,
        route: (window.__lpNative && window.__lpNative.kalshiNative &&
                window.__lpNative.kalshiNative.configured) ? "direct" :
               (last && last.balance != null) ? "worker" : "none",
        kill: window.__lpKillCache ? !!window.__lpKillCache.killed : (last ? last.killed : null),
        lastCheckAt: last ? last.at : null, balance: last ? last.balance : null,
        keyConfigured: last ? last.keyConfigured : null, authError: last ? last.authError : null,
        error: last ? last.error : null,
        quotaHold: !!(window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil)}; })(),
    fills: (() => { const recent = (A.pos || []).filter(q => q.t && now - q.t < 3600);
      return {realistic: realisticOn(),
        simulatedRecent: recent.filter(q => q.simulated).length,
        wideSpreadRecent: recent.filter(q => q.entrySpread != null &&
          q.entrySpread > lpSpreadCapC(q.leftAtEntry != null ? q.leftAtEntry : 900)).length,
        legacyRecent: recent.filter(q => q.fillMode === "legacy").length}; })(),
    worker: {quotaHold: !!(window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil),
             requestsToday: window.__lpReqToday ? window.__lpReqToday() : null}
  };
};
window.__lpAskAI = function () { return askAI(true); };
window.__lpRefreshForecast = function () { try { LIVE_REMAINDER = null; refreshWindowPrediction(); dirty = true; return true; } catch (e) { return false; } };
window.__lpReconnectFeed = function () { try { connect(); return true; } catch (e) { return false; } };

// __LP_NATIVE_HOOKS_START__
// Android bridge hooks (harmless on web): on-device saved-windows file +
// foreground-service tick merge. Kept in BOTH web and Android trees so a
// www sync can never wipe them again.
window.__lpWindowsSnapshot = function () {
  const rows = (WH2.rows || []).slice().sort((a, b) => a.close - b.close);
  let watchdog = [];
  try { watchdog = JSON.parse(localStorage.getItem("lp_watchdog_log_v1") || "[]"); } catch (e) {}
  return {exportedAt: new Date().toISOString(), count: rows.length, windows: rows,
          aiMemory: (typeof AI_MEM !== "undefined" ? AI_MEM : []), watchdog};
};
// Local window sync conflict rule (shared by device-file sync + import):
// merge by close time, dedupe, most-complete record wins, never delete.
function windowCompleteness(w) {
  if (!w) return -1;
  let p = w.path;
  if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = null; } }
  let score = Array.isArray(p) ? p.filter(v => v != null && isFinite(v) && v > 0).length * 2 : 0;
  if (+w.strike > 0) score += 2;
  if (+w.end > 0) score += 2;
  if (+w.settle_avg > 0) score += 3;
  if (w.quote_up != null && isFinite(+w.quote_up)) score += 2;
  if (w.pathSrc) score += 1;
  if (w.flags) score += 1;
  if (w.snap) score += 1;
  return score;
}
window.__lpWindowCompleteness = windowCompleteness;
window.__lpWindowsRestore = function (rows) {
  if (!HDB.db || !Array.isArray(rows)) return null; // not ready: bridge retries
  let added = 0, updated = 0, kept = 0;
  for (const row of rows) {
    if (!row || !(+row.close > 0)) continue;
    const local = (WH2.rows || []).find(x => +x.close === +row.close);
    if (!local) { histSave(row); added++; }
    else if (windowCompleteness(row) > windowCompleteness(local)) {
      histSave(Object.assign({}, local, row)); updated++;
    } else kept++;
  }
  return {added, updated, kept, total: (WH2.rows || []).length};
};
window.__lpNativeMerge = function (ticks) {
  if (!Array.isArray(ticks) || !ticks.length) return {windows: 0, points: 0, graded: 0};
  const now = nowS(), byWin = new Map();
  for (const tk of ticks) {
    if (!tk || !isFinite(+tk.t) || !(+tk.p > 0)) continue;
    const open = Math.floor(+tk.t / 900) * 900;
    if (!byWin.has(open)) byWin.set(open, []);
    byWin.get(open).push(tk);
    if (+tk.t === open && open > 0) { // boundary tick = previous window's final close
      if (!byWin.has(open - 900)) byWin.set(open - 900, []);
      byWin.get(open - 900).push(tk);
    }
  }
  let windows = 0, points = 0, recoveredWindows = 0;
  for (const [open, ts] of byWin) {
    ts.sort((a, b) => a.t - b.t);
    if (open + 900 > now) { // current window: feed chart ticks only
      try {
        const seen = new Set((S.ticks || []).map(x => x[0]));
        for (const tk of ts) if (!seen.has(+tk.t)) { S.ticks.push([+tk.t, +tk.p]); points++; }
        S.ticks.sort((a, b) => a[0] - b[0]);
        if (S.ticks.length > 4000) S.ticks = S.ticks.slice(-4000);
      } catch (e) {}
      continue;
    }
    const path = new Array(16).fill(null);
    path[0] = +ts[0].p;
    for (let i = 1; i <= 15; i++) {
      const upto = ts.filter(tk => +tk.t <= open + i * 60);
      path[i] = upto.length ? +upto[upto.length - 1].p : path[i - 1];
    }
    const close = open + 900;
    const existing = (WH2.rows || []).find(x => +x.close === close);
    if (existing && Array.isArray(existing.path)) {
      let filled = 0;
      for (let i = 0; i < 16; i++) if (existing.path[i] == null && path[i] != null) { existing.path[i] = path[i]; filled++; }
      if (filled) {
        if (!existing.pathSrc) existing.pathSrc = "native-recorder";
        else if (String(existing.pathSrc).indexOf("native") < 0) existing.pathSrc += "+native-recorder";
        histSave(existing); points += filled;
      }
      windows++; if (filled && close < now - 1200) recoveredWindows++;
    } else if (!existing && ts.length >= 5) { // ignore stray boundary-only windows
      const strikeTick = ts.find(tk => +tk.strike > 0);
      const strike = strikeTick ? +strikeTick.strike : path[0];
      histSave({close, open, strike, end: path[15], up: path[15] >= strike ? 1 : 0,
        sigma: (typeof S !== "undefined" ? S.sigma : null),
        strikeSrc: strikeTick ? "kalshi-native" : "native-open", path, pathSrc: "native-recorder"});
      windows++; points += 16; if (close < now - 1200) recoveredWindows++;
    }
  }
  let graded = 0;
  try { if (typeof scorePastForecasts === "function") { scorePastForecasts(); graded = 1; } } catch (e) {}
  try { if (typeof aiMemGrade === "function") aiMemGrade(); } catch (e) {}
  try { window.dispatchEvent(new CustomEvent("lp-windows-merged")); } catch (e) {}
  try { dirty = true; } catch (e) {}
  return {windows, points, graded, recoveredWindows};
};
window.__lpGoHome = function () {
  try { if (curView !== "home") { setView("home"); return true; } } catch (e) {}
  return false;
};
// Local model (shadow, v51): read-only state for local-model.js. Nothing
// in the trade/forecast path reads the local model back.
window.__lpState = function () {
  try {
    const now = nowS(), m = model(now);
    let quoteUp = null;
    if (kFresh(now)) { const {yb, ya} = K.m; if (yb != null && ya != null && ya >= yb) quoteUp = (yb + ya) / 200; }
    return {price: S.price, strike: S.strike, open: S.open, close: S.close, now,
      candles: S.candles, saved: WH2.rows, quoteUp,
      modelP: m ? m.p : null,
      enabled: ST.localModel !== false, overlay: ST.localModelOverlay !== false,
      sensitivity: ST.localModelSensitivity, blendCapPct: ST.localModelBlendCap,
      minConf: ST.localModelMinConf};
  } catch (e) { return null; }
};
window.__lpSetLocalModelPref = function (key, val) {
  const ok = ["localModel", "localModelOverlay", "localModelSensitivity",
    "localModelBlendCap", "localModelMinConf"];
  if (!ok.includes(key)) return;
  ST[key] = val; if (key === "localModel") ST.localModelExplicit = true; if (key === "localModelOverlay") ST.localModelOverlayExplicit = true; saveST(); applySettings();
  const map = {localModel: "#s_localModel", localModelOverlay: "#s_localModelOverlay",
    localModelSensitivity: "#s_localModelSens", localModelBlendCap: "#s_localModelCap",
    localModelMinConf: "#s_localModelConf"};
  const el = $(map[key]); if (el) { if (el.type === "checkbox") el.checked = !!val; else el.value = val; }
};
// __LP_NATIVE_HOOKS_END__
requestAnimationFrame(draw);
  const pn = performance.now(); if (pn - lastDrawAt < 1000 / (+ST.fps || 30) - 3) return; lastDrawAt = pn;
  const cv = $("#chart"), w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  if (S.price == null || S.strike == null) { g.fillStyle = "#8593a3"; g.font = "14px system-ui"; g.fillText("Connecting to live price…", 14, 28); return; }
  S.disp += (S.price - S.disp) * 0.3;
  if (Math.abs(S.price / S.disp - 1) > 0.001) S.disp = S.price; // never lag >0.1% behind live
  const now = nowS();
  const CW = lpChartWindow(S.range, S.open, S.close, now, ghostSec(), V.zoom, V.pan);
  let t0 = CW.t0, t1 = CW.t1;
  V.s0 = CW.base; V.b1 = CW.b1; V.t0 = t0; V.t1 = t1;
  if (S.range === 15) { V.zoom = Math.max(V.zoom, CW.zoom); V.pan = CW.pan; }

  const firstTick = S.ticks.length ? S.ticks[0][0] : Infinity;
  const pts = [];
  // Recorded/saved windows: stitch their minute paths into the chart so history
  // goes back as far as saved windows do, not just the candle fetch.
  const firstCandle = S.candles.length ? S.candles[0][0] : Infinity;
  for (const w of (WH2.rows || [])) {
    if (!w || !(w.close > t0 - 900) || w.close - 900 > Math.min(firstCandle, firstTick)) continue;
    let path = w.path;
    if (typeof path === "string") { try { path = JSON.parse(path); } catch(e) { path = null; } }
    if (Array.isArray(path)) {
      for (let i = 0; i < path.length; i++) {
        const t = w.close - 900 + i * 60, v = +path[i];
        if (path[i] != null && isFinite(v) && v > 0 && t >= t0 - 120 && t < Math.min(firstCandle, firstTick)) pts.push([t, v, 1]);
      }
    } else if (w.end > 0 && w.close >= t0 - 120 && w.close < Math.min(firstCandle, firstTick)) {
      pts.push([w.close, +w.end, 1]);
    }
  }
  for (const c of S.candles) { const te = c[0] + 60; if (te > now || te < t0 - 120) continue;
    // Fill gaps (app closed/backgrounded) with real candle closes instead of a straight line.
    let nearTick = false; for (const p of S.ticks) { if (Math.abs(p[0] - te) < 90) { nearTick = true; break; } if (p[0] > te + 90) break; }
    if (!nearTick) pts.push([te, c[2], 2]); }
  for (const p of S.ticks) if (p[0] >= t0 - 120 && p[0] <= t1) pts.push([p[0], p[1], 3]);
  pts.push([now, S.price, 4]); // endpoint IS live price (label asserts equal)
  const SEG = lpChartSegments(pts.filter(q => q[0] >= t0 - 120 && q[0] <= t1));
  const ptsD = SEG.points;
  const lastPt = SEG.points.length ? SEG.points[SEG.points.length - 1] : null;
  window.__lpChartStats = {range: S.range, span: Math.round(t1 - t0), t0, t1,
    segments: SEG.segments.length, breaks: SEG.breaks.length,
    lastPt: lastPt ? lastPt[1] : null, livePrice: S.price,
    lastPtDevPct: lastPt && S.price ? +Math.abs(lastPt[1] / S.price - 1).toFixed(5) : null,
    expectedSpan: S.range >= 60 ? S.range * 60 : null,
    labels: chartLabelQueue ? chartLabelQueue.length : 0};

  const visPrices = [];
  for (const [t, p] of ptsD) if (t >= t0 && t <= t1) visPrices.push(p);
  let [lo, hi] = lpRobustRange(visPrices, [S.strike, S.price, S.disp], V.yz);
  const REM = liveRemainderForecast();
  const GH = ghostForecast(now);
  // Forecast wicks only stretch the axis when near live price (stale
  // preserved forecasts far away must not blow out the scale).
  const nearPx = (v) => isFinite(v) && Math.abs(v / S.price - 1) < 0.006;
  if (ST.showPred !== false && PRED && PRED.candles) for (const c of PRED.candles) if (c.t >= t0 && c.t <= t1) { if (nearPx(c.l)) lo=Math.min(lo,c.l); if (nearPx(c.h)) hi=Math.max(hi,c.h); }
  if (ST.showPred !== false && ST.predHist !== false && S.range <= 15) for (const f of PRED_HIST) if ((!PRED || f.for !== PRED.for) && f.for >= S.open - 900 && !lpForecastStale(f, S.open, S.price)) for (const c of f.candles) if (c.t >= t0 && c.t <= t1) { if (nearPx(c.l)) lo = Math.min(lo, c.l); if (nearPx(c.h)) hi = Math.max(hi, c.h); }
  if (ST.showPred !== false && REM && Array.isArray(REM.candles))
    for (const c of REM.candles) if (c.t >= t0 && c.t <= t1) { if (nearPx(c.l)) lo = Math.min(lo, c.l); if (nearPx(c.h)) hi = Math.max(hi, c.h); }
  if ((ST.chartType || "area") === "candle")
    for (const c of S.candles) if (c[0] + 60 >= t0 && c[0] <= t1 && Number.isFinite(c[3]) && Number.isFinite(c[4])) { lo = Math.min(lo, c[4]); hi = Math.max(hi, c[3]); }
  const LM = (ST.localModel !== false && ST.localModelOverlay !== false && window.__lpLocalModel)
    ? window.__lpLocalModel.current() : null;
  if (LM && LM.status === "ok" && LM.q10 != null && LM.q90 != null &&
      Math.abs(LM.q10 / S.price - 1) < 0.01 && Math.abs(LM.q90 / S.price - 1) < 0.01) {
    lo = Math.min(lo, LM.q10); hi = Math.max(hi, LM.q90);
  }
  if (GH && ST.ghostFit === true) for (const p of GH) if (p.t >= t0 && p.t <= Math.min(t1, S.close)) { lo = Math.min(lo, p.c - p.d1 * 0.5); hi = Math.max(hi, p.c + p.d1 * 0.5); }
  const pad = Math.max((hi - lo) * 0.14, S.strike * 0.0002);
  const yc0 = (lo + hi) / 2, yh0 = (hi - lo + 2 * pad) / 2 / V.yz, tl = yc0 - yh0, th = yc0 + yh0;
  [yMin, yMax] = lpFitAxisWindow(yMin, yMax, tl, th, S.range === 15);
  if (window.__lpChartStats) { window.__lpChartStats.yLo = yMin; window.__lpChartStats.yHi = yMax;
    window.__lpChartStats.ySpanPct = S.price ? +((yMax - yMin) / S.price * 100).toFixed(3) : null; }

  const L = 6, R = 66, T = 8, B = 20, PW = w - L - R, PH = h - T - B;
  const X = (t) => L + (t - t0) / (t1 - t0) * PW, Y = (p) => T + (yMax - p) / (yMax - yMin) * PH;
  V.L = L; V.PW = PW; V.T = T; V.PH = PH;
  beginChartLabels(L, T, PW, PH);
  const up = S.disp >= S.strike;
  const upCol = cssv("--up") || "#2ee59d";
  const dnCol = cssv("--dn") || "#ff5a5f";
  const col = up ? upCol : dnCol;

  g.font = CC("axisSize", 11) + "px system-ui"; g.textBaseline = "middle";
  g.strokeStyle = CC("gridColor", cssv("--line") || "#1c2733"); g.lineWidth = 1; g.fillStyle = CC("axisColor", cssv("--mut") || "#8593a3");
  for (let i = 0; i <= 4; i++) {
    const p = yMin + (yMax - yMin) * i / 4, y = Y(p);
    if (ST.chartGrid !== false) { g.beginPath(); g.moveTo(L, y); g.lineTo(L + PW, y); g.stroke(); }
    g.textAlign = "left"; g.fillText("$" + Math.round(p).toLocaleString(), L + PW + 6, y);
  }
  g.textAlign = "center"; g.textBaseline = "alphabetic";
  const stepMin = Math.max(1, Math.round((t1 - t0) / 60 / 4)), stepS = stepMin * 60;
  for (let t = Math.ceil(t0 / stepS) * stepS; t < t1; t += stepS) g.fillText(fmtT(t), clamp(X(t), 24, L + PW - 24), h - 5);

  g.save(); g.beginPath(); g.rect(L, T, PW, PH); g.clip();
  const accent = cssv("--accent") || "#f7931a";
  if (ST.winShade !== false) {
    g.fillStyle = (ST.cc && ST.winShadeColor) ? ST.winShadeColor : col;
    g.globalAlpha = 0.045; g.fillRect(X(S.open), T, X(S.close) - X(S.open), PH); g.globalAlpha = 1;
  }
  if (ST.ocMarks !== false) {
    g.strokeStyle = "rgba(150,160,175,0.35)"; g.setLineDash([4, 5]);
    for (const ts of [S.open, S.close]) { g.beginPath(); g.moveTo(X(ts), T); g.lineTo(X(ts), T + PH); g.stroke(); }
    g.setLineDash([]);
  }
  if (ST.chartStrike !== false && S.range > 15) {
    // Per-window strike steps (segmented, never one line across windows).
    g.save(); g.strokeStyle = CC("strikeColor", accent); g.globalAlpha = 0.55;
    g.lineWidth = 1.2; g.setLineDash([6, 4]);
    const steps = (WH2.rows || []).filter(w => +w.strike > 0 && w.close > t0 && w.close - 900 < t1)
      .map(w => [w.close - 900, w.close, +w.strike]);
    steps.push([S.open, S.close, S.strike]);
    for (const [a, b, st] of steps) { g.beginPath(); g.moveTo(X(Math.max(a, t0)), Y(st)); g.lineTo(X(Math.min(b, t1)), Y(st)); g.stroke(); }
    g.restore();
    drawChartLabel(g, fmt$(S.strike) + " strike (current)", L + 3, Y(S.strike) - 18, accent, L, PW, 100);
  } else if (ST.chartStrike !== false) {
    g.strokeStyle = CC("strikeColor", accent); g.lineWidth = CC("strikeWidth", 1.5); g.setLineDash(({solid: [], dot: [2, 4], dash: [6, 4]})[CC("strikeStyle", "dash")] || [6, 4]); g.beginPath(); g.moveTo(L, Y(S.strike)); g.lineTo(L + PW, Y(S.strike)); g.stroke(); g.setLineDash([]);
    drawChartLabel(g, fmt$(S.strike) + " strike", L + 3, Y(S.strike) - 18, accent, L, PW, 100);
  }
  if (S.gap && S.gap.to >= t0 && S.gap.from <= t1) {
    g.save(); g.strokeStyle = "rgba(255,209,102,0.5)"; g.setLineDash([3, 4]); g.lineWidth = 1;
    g.beginPath(); g.moveTo(X(S.gap.to), T); g.lineTo(X(S.gap.to), T + PH); g.stroke(); g.setLineDash([]); g.restore();
    drawChartLabel(g, "gap " + Math.round((S.gap.to - S.gap.from) / 60) + "m (app suspended)",
      X(S.gap.to) + 4, T + 40, "#ffd166", L, PW, 65);
  }
  const chartMode = ST.chartType || "area";
  if (chartMode === "candle" && S.candles.length) {
    const visible = S.candles.filter(c => c[0] + 60 >= t0 && c[0] <= t1);
    const cw = clamp(PW / Math.max(visible.length, 1) * .58, 2, 9);
    for (const c of visible) {
      const x = X(c[0] + 30), o = c[1], cl = c[2], hiC = c[3], loC = c[4], rising = cl >= o;
      const cc = rising ? (ST.cc && ST.candleUp ? ST.candleUp : upCol) : (ST.cc && ST.candleDn ? ST.candleDn : dnCol);
      g.strokeStyle = cc; g.fillStyle = cc; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, Y(hiC)); g.lineTo(x, Y(loC)); g.stroke();
      const top = Math.min(Y(o), Y(cl)), bh = Math.max(1.5, Math.abs(Y(cl) - Y(o)));
      g.fillRect(x - cw/2, top, cw, bh);
    }
  } else {
    // Segments break at >90s gaps / >0.35% jumps; never connect across.
    g.beginPath();
    for (const seg of SEG.segments) seg.forEach(([t, p], i) => { const x = X(t), y = Y(p); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    if (chartMode === "area") {
      const grad = g.createLinearGradient(0, T, 0, T + PH);
      grad.addColorStop(0, col); grad.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grad; g.globalAlpha = CC("fillAlpha", 24) / 100;
      for (const seg of SEG.segments) {
        if (seg.length < 2) continue;
        const path = new Path2D();
        seg.forEach(([t, p], i) => { const x = X(t), y = Y(p); i ? path.lineTo(x, y) : path.moveTo(x, y); });
        path.lineTo(X(seg[seg.length-1][0]), T + PH); path.lineTo(X(seg[0][0]), T + PH); path.closePath();
        g.fill(path);
      }
      g.globalAlpha = 1;
    }
    for (const br of SEG.breaks.filter(b => b.to >= t0 && b.to <= t1).slice(-3))
      drawChartLabel(g, br.kind === "gap" ? "gap " + Math.max(1, Math.round(br.dt / 60)) + "m"
        : "jump " + (br.jumpPct >= 0 ? "+" : "") + br.jumpPct.toFixed(2) + "%",
        X(br.to) + 4, T + 58, "#ffd166", L, PW, 45);
    g.strokeStyle = CC("lineColor", col); g.lineWidth = clamp(+ST.chartWidth || 2, 1, 4); g.lineJoin = "round"; g.lineCap = "round"; g.stroke();
  }
  if (ST.showPred !== false && ST.predHist !== false) {
    const hw = clamp(PW / 18 * .55, 3, 8);
    const gradeCap = lpGradeLabels(PRED_HIST, t0, t1, 3);
    for (const f of PRED_HIST) {
      if ((PRED && f.for === PRED.for) || f.for + 900 < t0 || f.for > t1) continue;
      if (S.range === 15 && f.for < S.open - 900) continue; // Window: current + previous only
      if (S.range > 15) {
        // Long ranges: graded pred/actual end markers only, no candle clusters.
        if (f.res && f.res.predEnd != null) {
          g.save(); g.beginPath(); g.arc(X(f.for + 900), Y(f.res.predEnd), 3, 0, 7);
          g.fillStyle = ST.ghostColor || "#b388ff"; g.fill();
          if (f.res.actualEnd != null) { g.beginPath(); g.arc(X(f.for + 900), Y(f.res.actualEnd), 3, 0, 7);
            g.strokeStyle = "#fff"; g.lineWidth = 1; g.stroke(); }
          g.restore();
        }
        continue;
      }
      if (lpForecastStale(f, S.open, S.price)) continue; // stale: grading facts only, not main chart
      g.save(); g.globalAlpha = 0.85; g.setLineDash([2, 2]); g.lineWidth = 1.2;
      for (const c of f.candles) {
        if (c.t + 60 < t0 || c.t > t1) continue;
        const x = X(c.t + 30); g.strokeStyle = c.c >= c.o ? upCol : dnCol;
        g.beginPath(); g.moveTo(x, Y(c.h)); g.lineTo(x, Y(c.l)); g.stroke();
        g.strokeRect(x - hw / 2, Math.min(Y(c.o), Y(c.c)), hw, Math.max(1.5, Math.abs(Y(c.c) - Y(c.o))));
      }
      g.setLineDash([]);
      // Forecast grade markers (v60): ✓ green / ✗ red + actual dot +
      // body outline, as each forecast minute completes. Window view
      // only, markers only (no per-candle text) to stay decluttered.
      if (ST.showForecastGrades !== false && S.range === 15) {
        const actualByT = {};
        for (const ac of S.candles || []) if (ac && ac[0] + 60 <= now) actualByT[ac[0]] = ac[2];
        g.save(); g.globalAlpha = 1; g.setLineDash([]);
        g.font = "bold 10px system-ui"; g.textAlign = "center"; g.textBaseline = "middle";
        for (const mk of lpForecastGradeMarks(f, actualByT, wrongCandleTolerance, now)) {
          if (mk.t + 60 < t0 || mk.t > t1) continue;
          const x = X(mk.t + 30), colM = mk.wrong ? dnCol : upCol;
          g.strokeStyle = colM; g.lineWidth = 1.6;
          g.strokeRect(x - hw / 2 - 1, Math.min(Y(mk.o), Y(mk.fc)) - 1,
            hw + 2, Math.max(3, Math.abs(Y(mk.fc) - Y(mk.o)) + 2));
          g.beginPath(); g.arc(x, Y(mk.actual), 2.6, 0, 7);
          g.fillStyle = "#fff"; g.fill(); g.strokeStyle = colM; g.lineWidth = 1.2; g.stroke();
          g.fillStyle = colM;
          g.fillText(mk.wrong ? "✗" : "✓", x,
            mk.wrong ? Y(mk.l) + 9 : Y(mk.h) - 9);
        }
        g.restore();
      }
      // Saved predicted-end line: dashed polyline through the forecast closes,
      // end dot + pred/actual labels. Stays after close for past windows.
      ensureForecastLine(f);
      if (f.line && f.line.length > 1) {
        g.globalAlpha = 0.95; g.strokeStyle = ST.ghostColor || "#b388ff"; g.lineWidth = 2; g.setLineDash([6, 4]);
        g.beginPath(); f.line.forEach(([t, p], i) => { const x = X(t), y = Y(p); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke(); g.setLineDash([]);
        const [et, ep] = f.line[f.line.length - 1];
        g.beginPath(); g.arc(X(et), Y(ep), 3.5, 0, 7); g.fillStyle = ST.ghostColor || "#b388ff"; g.fill();
        const recent = PRED_HIST.filter(x => x.for + 900 >= t0 && x.for <= t1).slice(-3).includes(f);
        if (recent || f.for === S.open) {
          const ae = f.res && f.res.actualEnd != null ? f.res.actualEnd : null;
          drawChartLabel(g, "pred end " + fmt$(ep, 0) + (ae != null ? " · actual " + fmt$(ae, 0) : ""),
            X(et) - 120, Y(ep) - 18, ST.ghostColor || "#b388ff", L, PW, f.for === S.open ? 90 : 50);
        }
        g.globalAlpha = 0.85;
      }
      const wrong = f.res && f.res.candleErrs ? wrongCandleCount(f.res.candleErrs) : 0;
      const flabel = f.res ? (f.res.dir ? "✓ " : "✗ ") + (w < 520 ? "" : "FORECAST ") + (f.res.end >= 0 ? "+" : "") + (f.res.end * 100).toFixed(3) + "%" + (wrong ? " · " + wrong + " wrong" : "") :
        f.for === S.open ? (f.partial ? "FORECAST · current remainder" : "FORECAST · current window") : "FORECAST · preserved";
      if (!f.res || gradeCap.show.has(f.for))
        drawChartLabel(g, flabel, X(Math.max(f.for, f.candles[0] ? f.candles[0].t : f.for)) + 4, T + PH - 20, ST.ghostColor || "#b388ff", L, PW, 40);
      g.restore();
    }
    if (gradeCap.hidden > 0)
      drawChartLabel(g, "+" + gradeCap.hidden + " more forecast grades", L + 4, T + PH - 20, ST.ghostColor || "#b388ff", L, PW, 35);
  }
  if (ST.showPred !== false && PRED && Array.isArray(PRED.candles) && PRED.for >= S.open) {
    const pcw = clamp(PW / 18 * .55, 3, 8);
    g.save(); g.globalAlpha = 0.62; g.setLineDash([3,3]); g.strokeStyle = ST.ghostColor || "#b388ff";
    g.beginPath(); g.moveTo(X(PRED.for),T); g.lineTo(X(PRED.for),T+PH); g.stroke(); g.setLineDash([]);
    for (const c of PRED.candles) {
      if (c.t+60<t0 || c.t>t1) continue;
      const x=X(c.t+30), rise=c.c>=c.o, cc=rise?upCol:dnCol;
      g.strokeStyle=cc; g.fillStyle=cc; g.lineWidth=1.2;
      g.beginPath(); g.moveTo(x,Y(c.h)); g.lineTo(x,Y(c.l)); g.stroke();
      g.globalAlpha=0.52; g.fillRect(x-pcw/2,Math.min(Y(c.o),Y(c.c)),pcw,Math.max(1.5,Math.abs(Y(c.c)-Y(c.o)))); g.globalAlpha=0.62;
    }
    ensureForecastLine(PRED);
    if (PRED.line && PRED.line.length > 1) {
      g.globalAlpha = 0.95; g.strokeStyle = ST.ghostColor || "#b388ff"; g.lineWidth = 2; g.setLineDash([6, 4]);
      g.beginPath(); PRED.line.forEach(([t, p], i) => { const x = X(t), y = Y(p); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke(); g.setLineDash([]);
      const [et, ep] = PRED.line[PRED.line.length - 1];
      g.beginPath(); g.arc(X(et), Y(ep), 3.5, 0, 7); g.fillStyle = ST.ghostColor || "#b388ff"; g.fill();
      drawChartLabel(g, "pred end " + fmt$(ep, 0), X(et) - 110, Y(ep) - 18, ST.ghostColor || "#b388ff", L, PW, 90);
      g.globalAlpha = 0.62;
    }
    drawChartLabel(g, (w < 520 ? "NEXT FORECAST" : "NEXT-WINDOW FORECAST") + (PRED.anchor ? " · anchored " + fmt$(PRED.anchor, 0) : ""),
      X(PRED.for) + 4, T + 4, ST.ghostColor || "#b388ff", L, PW, 70);
    g.restore();
  }
  if (ST.showPred !== false && REM && Array.isArray(REM.candles)) {
    g.save(); g.globalAlpha = 0.95; g.strokeStyle = "#ffd166"; g.lineWidth = 2; g.setLineDash([5,4]);
    g.beginPath(); g.moveTo(X(now), Y(S.disp));
    for (const c of REM.candles) g.lineTo(X(c.t + 60), Y(c.c));
    g.stroke(); g.setLineDash([]);
    drawChartLabel(g, "LIVE REMAINDER", X(now) + 4, T + 22, "#ffd166", L, PW, 80);
    if (REM.candles.length) drawChartLabel(g, "remainder end " + fmt$(REM.candles[REM.candles.length-1].c, 0), X(S.close) - 118, Y(REM.candles[REM.candles.length-1].c) - 18, "#ffd166", L, PW, 88);
    g.restore();
  }
  if (GH) {
    const gc = ST.ghostColor || "#b388ff", line = () => { g.beginPath(); GH.forEach((p, i) => { const x = X(p.t), y = Y(p.c); i ? g.lineTo(x, y) : g.moveTo(x, y); }); };
    const band = (k, a) => { g.beginPath(); GH.forEach((p, i) => { const x = X(p.t), y = Y(p.c + p[k]); i ? g.lineTo(x, y) : g.moveTo(x, y); }); for (let i = GH.length - 1; i >= 0; i--) g.lineTo(X(GH[i].t), Y(GH[i].c - GH[i][k])); g.closePath(); g.globalAlpha = a; g.fillStyle = gc; g.fill(); };
    g.save(); g.beginPath(); g.rect(L, T, PW, PH); g.clip();
    band("d2", 0.07); band("d1", 0.13);
    g.globalAlpha = 0.9; g.strokeStyle = gc; g.lineWidth = 2; g.lineCap = "round"; g.setLineDash([2, 5]); line(); g.stroke();
    const xc = X(S.close); g.globalAlpha = 0.45; g.lineWidth = 1; g.setLineDash([3, 4]); g.beginPath(); g.moveTo(xc, T); g.lineTo(xc, T + PH); g.stroke(); g.setLineDash([]);
    const lean = Math.abs(GH.pu - 0.5) < 0.005 ? "EVEN" : (GH.pu > 0.5 ? "UP " : "DOWN ") + pctDisp(Math.max(GH.pu, 1 - GH.pu)) + "% (history)";
    drawChartLabel(g, w < 520 ? "NEXT · " + lean : "NEXT WINDOW · lean " + lean,
      xc + 4, T + (PRED ? 22 : 4), gc, L, PW, 60);
    g.restore();
  }
  if (LM && LM.status === "ok" && LM.end != null && S.close >= t0 && S.close <= t1) {
    // Local model shadow overlay: q10-q90 band + end dot at window close.
    const xc = X(S.close), lc = "#4dd0e1";
    g.save();
    if (LM.q10 != null && LM.q90 != null) {
      g.strokeStyle = lc; g.globalAlpha = 0.75; g.lineWidth = 3; g.lineCap = "round";
      g.beginPath(); g.moveTo(xc, Y(LM.q90)); g.lineTo(xc, Y(LM.q10)); g.stroke();
      g.lineWidth = 1.5;
      for (const qv of [LM.q10, LM.q90]) { g.beginPath(); g.moveTo(xc - 4, Y(qv)); g.lineTo(xc + 4, Y(qv)); g.stroke(); }
    }
    g.globalAlpha = 1; g.beginPath(); g.arc(xc, Y(LM.end), 3.5, 0, 7);
    g.fillStyle = lc; g.fill(); g.strokeStyle = "#fff"; g.lineWidth = 1; g.stroke();
    g.restore();
    drawChartLabel(g, "local end " + fmt$(LM.end, 0), xc - 110, Y(LM.end) + 6, lc, L, PW, 85);
  }
  if (ST.chartMarkers !== false) for (const q of A.pos) {
    if (q.t < t0 || q.t > t1) continue;
    const x = X(q.t), y = Y(q.btc), s = 7, upq = q.side === "UP";
    g.beginPath();
    if (upq) { g.moveTo(x, y - s); g.lineTo(x + s, y + s); g.lineTo(x - s, y + s); }
    else { g.moveTo(x, y + s); g.lineTo(x + s, y - s); g.lineTo(x - s, y - s); }
    g.closePath(); g.fillStyle = upq ? upCol : dnCol; g.fill(); g.strokeStyle = "#fff"; g.lineWidth = 1.2; g.stroke();
  }
  const ex = X(now), ey = Y(S.disp), pulse = 4 + 3 * (0.5 + 0.5 * Math.sin(now * 4));
  g.beginPath(); g.arc(ex, ey, pulse + 3, 0, 7); g.fillStyle = col; g.globalAlpha = 0.25; g.fill(); g.globalAlpha = 1;
  g.beginPath(); g.arc(ex, ey, 4, 0, 7); g.fillStyle = col; g.fill();
  g.restore();

  const label = "$" + Math.round(S.disp).toLocaleString();
  g.fillStyle = col; g.fillRect(L + PW + 2, ey - 9, R - 4, 18);
  g.fillStyle = CC("tagText", "#081018"); g.textAlign = "left"; g.textBaseline = "middle"; g.font = "bold 11px system-ui";
  g.fillText(label, L + PW + 6, ey);
  $("#chartNow").textContent = "LIVE · " + (up ? "ABOVE STRIKE" : "BELOW STRIKE");
  $("#chartMove").textContent = (S.disp >= S.strike ? "+" : "") + (S.disp - S.strike).toFixed(2) + " vs strike";
  try { const mm = model(now); if (mm && mm.left <= 500 && (!V.snap || V.snap.close !== S.close)) { const R3 = PS.res; V.snap = {close: S.close, pUp: R3 && R3.pUp != null ? R3.pUp : null, pm: mm.p}; } } catch (e) {}
  try {
    const AR = arrowForecast(now);
    if (AR) {
      if (ST.showCone !== false) drawArrow(g, AR, X, Y, now, L, T, PW, PH, upCol, dnCol);
      if (ST.showSaw !== false) drawSawBadge(g, AR, L, T, PW, w < 520, !!(PRED || GH));
    }
  } catch (e) {}
  flushChartLabels(g);
  $("#czNow").hidden = !(Math.abs(V.pan) > 1 || V.zoom !== 1 || V.yz !== 1);
  if (V.cx != null && V.cx >= L && V.cx <= L + PW && V.cy >= T && V.cy <= T + PH) {
    const tt = t0 + (V.cx - L) / PW * (t1 - t0), pp = yMax - (V.cy - T) / PH * (yMax - yMin);
    if (ST.crosshair !== false) {
    g.save(); g.strokeStyle = ST.crosshairColor || "rgba(255,255,255,.35)"; g.globalAlpha = 0.45; g.setLineDash([4, 4]); g.lineWidth = 1;
    g.beginPath(); g.moveTo(V.cx, T); g.lineTo(V.cx, T + PH); g.moveTo(L, V.cy); g.lineTo(L + PW, V.cy); g.stroke(); g.restore();
    }
    g.font = "bold 11px system-ui"; g.textBaseline = "middle";
    g.fillStyle = "#2a3a4c"; g.fillRect(L + PW + 2, V.cy - 9, R - 4, 18);
    g.fillStyle = "#e8eef5"; g.textAlign = "left"; g.fillText("$" + Math.round(pp).toLocaleString(), L + PW + 6, V.cy);
    const ts = lpFmtT(tt);
    const tw = g.measureText(ts).width + 12, tx = clamp(V.cx - tw / 2, L, L + PW - tw);
    g.fillStyle = "#2a3a4c"; g.fillRect(tx, T + PH + 2, tw, 16);
    g.fillStyle = "#e8eef5"; g.textAlign = "center"; g.fillText(ts, tx + tw / 2, T + PH + 10);
  }
}

// ---------- wiring ----------
$("#up").onclick = () => bet("UP");
$("#down").onclick = () => bet("DOWN");
document.addEventListener("keydown", (e) => { if (e.target.tagName === "INPUT" || e.target.isContentEditable) return; if (e.key === "ArrowUp" && $("#up") && !$("#up").disabled) { e.preventDefault(); $("#up").onclick(); } else if (e.key === "ArrowDown" && $("#down") && !$("#down").disabled) { e.preventDefault(); $("#down").onclick(); } });
$("#ranges").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; S.range = +b.dataset.r; resetView(); document.querySelectorAll("#ranges button").forEach((x) => x.classList.toggle("on", x === b)); };

// ---------- chart zoom / pan / crosshair ----------
// Pure zoom math: keep the time at screen fraction fr fixed while span scales by f.
// pan is seconds the view's right edge sits left of the base right edge (V.b1).
/* lp-zoom-pure:start — extracted verbatim by synthetic tests */
function zoomView(v, f, fr) {
  const cfr = clamp(fr, 0, 1), tp = v.t0 + cfr * (v.t1 - v.t0);
  const zoom = clamp(v.zoom * f, 0.25, 40);
  const sp = v.s0 / zoom, n0 = tp - cfr * sp;
  return {zoom, pan: clamp(v.b1 - (n0 + sp), 0, Math.max(21600, v.s0 || 0))};
}
// Double-tap-to-reset decision. A tap only counts if the whole gesture was a
// single pointer that barely moved and was brief. Pinch gestures set tapOK
// false, so lifting both fingers can never read as a double tap (that was
// the v43-v46 bug: pinch zoom reset itself the moment fingers lifted).
function zoomTapDecision(s, nowMs) {
  if (!s.tapOK || s.pointers !== 0 || s.moved >= 6 || nowMs - s.downAt >= 500 || nowMs < (s.suppressUntil || 0))
    return {reset: false, lastTap: s.lastTap};
  return {reset: nowMs - s.lastTap < 300, lastTap: nowMs};
}
/* lp-zoom-pure:end */
function zoomAt(f, x) {
  if (!(V.PW > 10)) { const cv = $("#chart"); if (cv && cv.clientWidth > 90) { V.L = 6; V.PW = cv.clientWidth - 72; } }
  const r = zoomView(V, f, (x - V.L) / V.PW);
  V.zoom = r.zoom; V.pan = r.pan; syncCzNow();
}
// +/- buttons anchor at "now", not the right edge: in Window view the right edge is
// the future ghost-forecast area, so anchoring there zoomed into empty future and
// pushed the live price off-screen.
function nowAnchorX() {
  const fr = V.t1 > V.t0 ? (nowS() - V.t0) / (V.t1 - V.t0) : 1;
  return V.L + clamp(fr, 0, 1) * V.PW;
}
(function chartTouch() {
  const cv = $("#chart"), ptr = new Map();
  let pinch = null, lastTap = 0, moved = 0, tapOK = false, downAt = 0, suppressUntil = 0, gesturePointers = 0;
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  cv.addEventListener("pointerdown", (e) => {
    try { cv.setPointerCapture(e.pointerId); } catch (err) {}
    const p = pos(e);
    if (ptr.size === 0) { moved = 0; tapOK = true; downAt = Date.now(); gesturePointers = 1; }
    else { tapOK = false; gesturePointers = Math.max(gesturePointers, ptr.size + 1); }
    ptr.set(e.pointerId, p); V.cx = p[0]; V.cy = p[1];
    if (ptr.size === 2) { const [a, b] = [...ptr.values()]; pinch = {dx: Math.abs(a[0] - b[0]), dy: Math.abs(a[1] - b[1]), dist: Math.hypot(a[0] - b[0], a[1] - b[1])}; tapOK = false; }
  });
  cv.addEventListener("pointermove", (e) => {
    const p = pos(e);
    if (!ptr.has(e.pointerId)) { V.cx = p[0]; V.cy = p[1]; return; }
    const prev = ptr.get(e.pointerId); ptr.set(e.pointerId, p);
    if (ptr.size === 2 && pinch) {
      const [a, b] = [...ptr.values()], dx = Math.abs(a[0] - b[0]), dy = Math.abs(a[1] - b[1]);
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
      // Time zoom from true finger distance (diagonal pinch zooms too).
      if (pinch.dist > 8 && dist > 8) zoomAt(dist / pinch.dist, (a[0] + b[0]) / 2);
      if (dy > dx && pinch.dy > 8 && dy > 8) { V.yz = clamp(V.yz * Math.sqrt(dy / pinch.dy), 0.3, 12); syncCzNow(); }
      pinch = {dx, dy, dist}; V.cx = null; moved = 99; tapOK = false; return;
    }
    moved += Math.abs(p[0] - prev[0]) + Math.abs(p[1] - prev[1]);
    if (moved >= 6) tapOK = false;
    V.cx = p[0]; V.cy = p[1];
    if (moved > 6 && (e.pointerType !== "mouse" || (e.buttons & 1))) {
      V.pan = clamp(V.pan + (p[0] - prev[0]) / V.PW * (V.t1 - V.t0), 0, Math.max(21600, V.s0 || 0));
      syncCzNow();
      if (e.pointerType !== "mouse") V.cx = null;
    }
  });
  const end = (e) => {
    const wasMulti = gesturePointers > 1 || !!pinch;
    ptr.delete(e.pointerId);
    if (ptr.size < 2) pinch = null;
    if (ptr.size === 1) moved = 99; // remaining finger: no tap, no pan jump (prev pos is current)
    if (ptr.size === 0) {
      if (e.type === "pointerup") {
        const d = zoomTapDecision({tapOK, moved, downAt, lastTap, suppressUntil, pointers: 0}, Date.now());
        lastTap = d.lastTap;
        if (d.reset) { resetView(); V.cx = null; }
      }
      if (wasMulti) suppressUntil = Date.now() + 350; // pinch lift != tap
      gesturePointers = 0; tapOK = false;
    }
  };
  cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
  cv.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") V.cx = null; });
  cv.addEventListener("wheel", (e) => {
    e.preventDefault(); const f = Math.exp(-e.deltaY * 0.0015);
    if (e.shiftKey) { V.yz = clamp(V.yz * f, 0.3, 12); syncCzNow(); } else zoomAt(f, pos(e)[0]);
  }, {passive: false});
  $("#czIn").onclick = () => zoomAt(1.5, nowAnchorX());
  $("#czOut").onclick = () => zoomAt(1 / 1.5, nowAnchorX());
  $("#czNow").onclick = resetView;
})();
var STK = "";
function renderStakes() {
  const box = $("#stakes"); if (!box || !(A.balance > 0)) return;
  let amts = ST.stakeDyn === false ? [5, 10, 25, 50] : String(ST.stakePcts || "1,2,5,10").split(",").map(Number).filter((x) => x > 0 && x <= 100).slice(0, 6).map((p) => { const a = A.balance * p / 100, st = a < 20 ? 1 : a < 100 ? 5 : a < 1000 ? 25 : 100; return Math.max(1, Math.round(a / st) * st); });
  amts = [...new Set(amts)].sort((a, b) => a - b);
  const cur = $("#stake").value, key = amts.join(",") + "|" + cur; if (key === STK) return; STK = key;
  const inp = $("#stake"); box.innerHTML = '<span class="lbl" style="margin-right:2px">Stake $</span>' + amts.map((a) => '<button data-s="' + a + '"' + (String(a) === cur ? ' class="on"' : "") + ">" + a + "</button>").join(""); if (inp) box.appendChild(inp);
}
$("#stakes").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; $("#stake").value = b.dataset.s; document.querySelectorAll("#stakes button").forEach((x) => x.classList.toggle("on", x === b)); };
if (ST.stakeUsd > 0) $("#stake").value = ST.stakeUsd;
$("#stake").oninput = () => { const v = parseFloat($("#stake").value); if (v > 0) { ST.stakeUsd = v; saveST(); } document.querySelectorAll("#stakes button").forEach((x) => x.classList.toggle("on", x.dataset.s === $("#stake").value)); };
document.querySelector(".tabs").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; S.tab = b.dataset.t; document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("on", x === b)); dirty = true; };
$("#reset").onclick = () => { if (confirm("Reset your paper account to " + fmt$(ST.startBal, 0) + " and clear all bets?")) { A = {balance: ST.startBal, pos: [], nid: 1}; save(); dirty = true; toast("Account reset"); } };
$("#fee").checked = A.fee !== false; $("#fee").onchange = () => { A.fee = $("#fee").checked; save(); };

$("#list").addEventListener("pointerdown", (e) => {
  const all = e.target.closest("[data-sellall]");
  if (all) { const now = nowS(); if (!ST.confirmSell || (armed.id === "all" && now - armed.t < 3)) { armed.id = null; const m = model(now); let c = 0; for (const q of A.pos.filter((x) => x.status === "open")) if (markC(q, m) != null) { sell(q.id); c++; } toast("Sold " + c + " position" + (c === 1 ? "" : "s")); } else { armed.id = "all"; armed.t = now; renderLists(); } return; }
  const b = e.target.closest("[data-sell]"); if (!b) return;
  const id = +b.dataset.sell, now = nowS();
  if (!ST.confirmSell || (armed.id === id && now - armed.t < 3)) { armed.id = null; sell(id); } else { armed.id = id; armed.t = now; renderLists(); }
});
let deferred = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; $("#install").hidden = false; });
$("#install").onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $("#install").hidden = true; };
window.addEventListener("appinstalled", () => { $("#install").hidden = true; });
let lastResumeSync = 0;
async function pullRecorderTicks() {
  if (!cloudRecOn()) return; // local recorder ticks cover gaps in app
  const tk = (localStorage.getItem("btc15_rec_token") || "").trim();
  if (!tk) return;
  try {
    const lastTick = S.ticks.length ? S.ticks[S.ticks.length - 1][0] : 0;
    if (lastTick && nowS() - lastTick < 120) return; // no real gap, nothing to pull
    const since = lastTick ? lastTick - 60 : nowS() - 7200;
    const r = await fetch("/api/ticks?since=" + since, {headers: {Authorization: "Bearer " + tk}});
    if (!r.ok) return;
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) return;
    const have = new Set(S.ticks.map(p => p[0]));
    let added = 0;
    for (const row of rows) { const t = +row.t, p = +row.p; if (t > since && p > 0 && !have.has(t)) { S.ticks.push([t, p]); added++; } }
    if (added) { S.ticks.sort((x, y) => x[0] - y[0]); if (S.ticks.length > 20000) S.ticks = S.ticks.slice(-20000); dirty = true; }
  } catch (e) {}
}
function resumeSync(reason) {
  const now = Date.now();
  if (now - lastResumeSync < 60000) return;
  lastResumeSync = now;
  try {
    if (!ws || ws.readyState > 1) { clearTimeout(wsTimer); wsTimer = null; connect(); }
    poll();
    if (typeof kalshiOff !== "function" || !kalshiOff()) loadKalshi();
    pullRecorderTicks();
    loadCandles().then(() => { backfill(); backfillWindowPaths(); settleAll(nowS());
      try { scorePastForecasts(); refreshWindowPrediction(); } catch (e) {} dirty = true; });
    // Pull windows the cloud recorder saved while this tab was away. Leader tab only,
    // at most once per 14 min (new windows only exist every 15 min) — visibility
    // flapping on a phone must not turn into a request stream.
    const syncBtn = $("#s_rsync"), lastAutoSync = +localStorage.getItem("lp_last_auto_sync") || 0;
    if (cloudRecOn() && syncBtn && localStorage.getItem("btc15_rec_token") && Date.now() - lastAutoSync > 840000 &&
        (!window.__lpIsLeader || window.__lpIsLeader())) {
      localStorage.setItem("lp_last_auto_sync", String(Date.now()));
      setTimeout(() => syncBtn.click(), 600);
    }
    dirty = true;
  } catch (e) { try { logErr("resumeSync", e); } catch (_) {} }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) resumeSync("visible"); });
window.addEventListener("pageshow", () => resumeSync("pageshow"));
window.addEventListener("online", () => resumeSync("online"));
let wl = null; const wake = async () => { try { if (ST.wake && navigator.wakeLock) wl = await navigator.wakeLock.request("screen"); } catch (e) {} }; wake(); document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });

// Independent collapse/expand state for analysis modules.
(function setupModules() {
  document.querySelectorAll("#callCard,#tellCard,#coachCard,#aiCard,#autoCard,#localCard,#patCard,#boardCard,#whaleCard").forEach(card => {
    card.classList.add("module");
    const header = card.querySelector(".sec-h");
    if (!header) return;
    const body = document.createElement("div");
    body.className = "module-body";
    // .module-keep rows (Auto Trader quick settings) stay visible collapsed.
    let anchor = header;
    while (anchor.nextSibling && anchor.nextSibling.classList && anchor.nextSibling.classList.contains("module-keep")) anchor = anchor.nextSibling;
    while (anchor.nextSibling) body.appendChild(anchor.nextSibling);
    anchor.after(body);
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "module-toggle";
    const narrow = !!(window.matchMedia && window.matchMedia("(max-width: 1099px)").matches);
    const collapsed = ST.collapsed[card.id] != null ? !!ST.collapsed[card.id] : (!!ST.startCollapsed || (narrow && (card.id === "coachCard" || card.id === "aiCard")));
    card.classList.toggle("collapsed", collapsed);
    btn.textContent = collapsed ? "Expand" : "Collapse";
    btn.setAttribute("aria-expanded", String(!collapsed));
    header.appendChild(btn);
    btn.addEventListener("click", () => {
      const next = !card.classList.contains("collapsed");
      card.classList.toggle("collapsed", next);
      ST.collapsed[card.id] = next;
      btn.textContent = next ? "Expand" : "Collapse";
      btn.setAttribute("aria-expanded", String(!next));
      saveST();
      // Keep the qol Fit collapse state in sync (two systems, one truth).
      try { window.dispatchEvent(new CustomEvent("lp-module-collapsed", {detail: {id: card.id, collapsed: next}})); } catch (e) {}
    });
  });
  // qol dock Expand all / Collapse all must also clear this system's state,
  // otherwise modules stay stuck collapsed (v50 bug).
  window.addEventListener("lp-modules-collapsed", (e) => {
    const collapsed = !!(e.detail && e.detail.collapsed);
    document.querySelectorAll("#callCard,#tellCard,#coachCard,#aiCard,#autoCard,#localCard,#patCard,#boardCard,#whaleCard").forEach(card => {
      card.classList.toggle("collapsed", collapsed);
      ST.collapsed[card.id] = collapsed;
      const b = card.querySelector(".module-toggle");
      if (b) { b.textContent = collapsed ? "Expand" : "Collapse"; b.setAttribute("aria-expanded", String(!collapsed)); }
    });
    saveST();
  });
  window.addEventListener("lp-module-collapsed", (e) => {
    if (!e.detail || !e.detail.id) return;
    const card = document.getElementById(e.detail.id);
    if (!card) return;
    const collapsed = !!e.detail.collapsed;
    card.classList.toggle("collapsed", collapsed);
    ST.collapsed[card.id] = collapsed;
    const b = card.querySelector(".module-toggle");
    if (b) { b.textContent = collapsed ? "Expand" : "Collapse"; b.setAttribute("aria-expanded", String(!collapsed)); }
    saveST();
  });
})();

// ---------- settings UI ----------
var CSSV;
function cssv(n) { CSSV = CSSV || {}; return CSSV[n] !== undefined ? CSSV[n] : (CSSV[n] = getComputedStyle(document.documentElement).getPropertyValue(n).trim()); }
const BGKEY = "btc15_bgimg";
function applyLook() {
  let layer = $("#bgLayer"), ui = $("#uiCustom");
  if (!ui) { ui = document.createElement("style"); ui.id = "uiCustom"; document.head.appendChild(ui); }
  if (!layer) { layer = document.createElement("div"); layer.id = "bgLayer"; document.body.prepend(layer); }
  let src = ""; try { src = localStorage.getItem(BGKEY) || ""; } catch (e) {}
  src = src || ST.bgUrl || "";
  if (src && !/^data:image\//i.test(src) && !/^https:\/\//i.test(src)) src = "";
  ui.textContent = "";
  const card = document.querySelector(".card"), mm = card ? (getComputedStyle(card).backgroundColor.match(/[\d.]+/g) || null) : null;
  const dim = clamp(+ST.bgDim >= 0 ? +ST.bgDim : 45, 0, 90) / 100, blur = clamp(+ST.bgBlur || 0, 0, 20), fit = ST.bgFit || "cover", ca = clamp(+ST.cardAlpha || 100, 30, 100) / 100;
  let css = "";
  if (src) {
    const u = 'url("' + src.replace(/\\/g, "%5C").replace(/"/g, "%22").replace(/[\r\n]/g, "") + '")';
    layer.style.cssText = "position:fixed;inset:-" + blur * 2 + "px;z-index:-1;pointer-events:none;overflow:hidden;filter:blur(" + blur + "px);background:" + (fit === "tile" ? u + " top left / auto repeat" : u + " center / " + fit + " no-repeat");
    css += "#bgLayer::after{content:'';position:absolute;inset:0;background:rgba(0,0,0," + dim + ")}html{background:var(--bg)}html body{background:transparent!important}#shell{position:relative;z-index:1}#app{position:relative;z-index:1}.topbar{z-index:100}.nav-mobile{z-index:120}.modal-bg{z-index:200}#toast{z-index:300}";
    if (mm && ca < 1) css += ".card{background-color:rgba(" + mm[0] + "," + mm[1] + "," + mm[2] + "," + ca + ")!important}";
  } else layer.style.cssText = "display:none";
  ui.textContent = css;
}
function applyDensity() {
  const t = ST.textSize || "normal";
  document.body.classList.toggle("compact", ST.density === "compact");
  document.documentElement.style.fontSize = ({small: "13px", large: "16px"})[t] || "";
  document.documentElement.style.setProperty("--tile-cols", String(ST.tileCols || 2));
}
function applyVisualSettings() {
  const root = document.documentElement;
  root.dataset.theme = ST.theme || "midnight";
  root.style.setProperty("--up", ST.upColor || "#2ee59d");
  root.style.setProperty("--dn", ST.dnColor || "#ff5a5f");
  root.style.setProperty("--accent", ST.accentColor || "#f7931a");
  const ch = clamp(+ST.chartHeight || 300, 180, 520);
  $("#chart").style.minHeight = ch + "px";
  $("#chart").style.height = "";
  // Optional full UI color overrides
  const setOrClear = (prop, val) => { if (ST.uiCustom && val) root.style.setProperty(prop, val); else root.style.removeProperty(prop); };
  setOrClear("--bg", ST.bgColor);
  setOrClear("--card", ST.cardColor);
  setOrClear("--txt", ST.txtColor);
  setOrClear("--mut", ST.mutColor);
  setOrClear("--line", ST.borderColor);
  setOrClear("--bg2", ST.sideColor);
  const rgb = (value) => {
    const hex = String(value).trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h = hex[1].length === 3 ? hex[1].split("").map(x => x + x).join("") : hex[1];
      return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    }
    const nums = String(value).match(/[\d.]+/g);
    return nums && nums.length >= 3 ? nums.slice(0, 3).map(Number) : null;
  };
  const luminance = (color) => {
    const channels = rgb(color);
    if (!channels) return null;
    const linear = channels.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const contrast = (a, b) => {
    const x = luminance(a), y = luminance(b);
    return x == null || y == null ? Infinity : (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const surfaces = ["--bg", "--bg2", "--card", "--card2"].map(name => getComputedStyle(root).getPropertyValue(name).trim());
  for (const name of ["--txt", "--mut", "--mut2"]) {
    const color = getComputedStyle(root).getPropertyValue(name).trim();
    const current = Math.min(...surfaces.map(surface => contrast(color, surface)));
    if (current < 4.5) {
      const candidates = ["#f1f5f9", "#111820"];
      candidates.sort((a, b) => Math.min(...surfaces.map(s => contrast(b, s))) - Math.min(...surfaces.map(s => contrast(a, s))));
      const candidate = candidates[0];
      if (Math.min(...surfaces.map(surface => contrast(candidate, surface))) > current) root.style.setProperty(name, candidate);
    }
  }
  document.body.classList.toggle("compact-mod", !!ST.compactMod);
  document.body.classList.toggle("reduce-motion", !!ST.reduceMotion);
  CSSV = {}; applyLook(); applyDensity();
  yMin = yMax = null;
}
function applySettings() {
  applyVisualSettings();
  $("#callCard").hidden = !ST.showCalls; $("#patCard").hidden = !ST.showPat; $("#boardCard").hidden = !ST.showBoard; $("#tellCard").hidden = !ST.showTell; $("#whaleCard").hidden = !ST.showWhale;
  const ac = $("#autoCard"); if (ac) ac.hidden = ST.showAuto === false;
  const cc = $("#coachCard"); if (cc) cc.hidden = ST.showCoach === false;
  const aic = $("#aiCard"); if (aic) aic.hidden = ST.showAI === false;
  const fcc = $("#forecasterCard"); if (fcc) fcc.hidden = ST.showForecaster === false;
  if (ST.showPat || ST.showBoard) PS.key = "";
  lastAn = 0; lastTell = 0;
}
(function buildSettings() {
  $("#s_theme").value = ST.theme || "midnight";
  $("#s_upcolor").value = ST.upColor || "#2ee59d"; $("#s_dncolor").value = ST.dnColor || "#ff5a5f"; $("#s_accent").value = ST.accentColor || "#f7931a";
  $("#s_charttype").value = ST.chartType || "area";
  $("#s_strike").checked = ST.chartStrike !== false; $("#s_grid").checked = ST.chartGrid !== false; $("#s_markers").checked = ST.chartMarkers !== false;
  $("#s_chartwidth").value = ST.chartWidth || 2; $("#s_chartheight").value = ST.chartHeight || 300;
  const visualBind = (id, key, getter) => { $(id).onchange = () => { ST[key] = getter($(id)); saveST(); applyVisualSettings(); }; };
  visualBind("#s_theme", "theme", e => e.value);
  visualBind("#s_upcolor", "upColor", e => e.value); visualBind("#s_dncolor", "dnColor", e => e.value); visualBind("#s_accent", "accentColor", e => e.value);
  visualBind("#s_charttype", "chartType", e => e.value);
  visualBind("#s_ghost", "ghost", e => e.checked); visualBind("#s_ghostFit", "ghostFit", e => e.checked); visualBind("#s_ghostColor", "ghostColor", e => e.value); visualBind("#s_ghostMin", "ghostMin", e => clamp(parseInt(e.value, 10) || 15, 1, 15));
  $("#s_ghost").checked = ST.ghost !== false; $("#s_ghostFit").checked = ST.ghostFit !== false; $("#s_ghostColor").value = ST.ghostColor || "#b388ff"; $("#s_ghostMin").value = ST.ghostMin || 15;
  $("#s_gclear").onclick = () => { if (confirm("Clear the forecast scoreboard?")) { GS.rows = []; GS.pend = []; try { localStorage.removeItem("btc15_gscore"); } catch (e) {} ghostStat(); } }; ghostStat();
  visualBind("#s_density", "density", e => e.value); visualBind("#s_textsize", "textSize", e => e.value); visualBind("#s_tilecols", "tileCols", e => parseInt(e.value, 10) || 2);
  $("#s_density").value = ST.density || "normal"; $("#s_textsize").value = ST.textSize || "normal"; $("#s_tilecols").value = String(ST.tileCols || 2);
  visualBind("#s_cc", "cc", e => e.checked); visualBind("#s_arrowLabel", "arrowLabel", e => e.checked); visualBind("#s_showMom", "showMom", e => e.checked); visualBind("#s_autoMomBlock", "autoMomBlock", e => e.checked); visualBind("#s_strikeStyle", "strikeStyle", e => e.value);
  ['arrowUp', 'arrowDn', 'arrowFontColor', 'lineColor', 'strikeColor', 'gridColor', 'axisColor', 'tagText'].forEach((k) => { visualBind("#s_c_" + k, k, e => e.value); $("#s_c_" + k).value = ST[k]; });
  [["arrowSize", 30, 250], ["arrowFont", 8, 24], ["fillAlpha", 0, 60], ["axisSize", 8, 16], ["strikeWidth", 1, 4], ["momZ", 0.5, 4]].forEach(([k, lo, hi]) => { visualBind("#s_n_" + k, k, e => clamp(parseFloat(e.value) || ST[k], lo, hi)); $("#s_n_" + k).value = ST[k]; });
  $("#s_cc").checked = !!ST.cc; $("#s_arrowLabel").checked = !!ST.arrowLabel; $("#s_showMom").checked = ST.showMom !== false; $("#s_autoMomBlock").checked = !!ST.autoMomBlock; $("#s_strikeStyle").value = ST.strikeStyle || "dash";
  const CP = {
    classic: {cc: false},
    neon: {cc: true, lineColor: "#00e5ff", arrowUp: "#39ff14", arrowDn: "#ff2bd6", arrowFontColor: "#ffffff", strikeColor: "#ffe600", gridColor: "#16324a", axisColor: "#7fdcff", tagText: "#001018", fillAlpha: 35, strikeStyle: "dot"},
    minimal: {cc: true, lineColor: "#e6e6e6", arrowUp: "#9ad1a5", arrowDn: "#d19a9a", strikeColor: "#888888", gridColor: "#222222", axisColor: "#777777", fillAlpha: 0, strikeWidth: 1, strikeStyle: "solid"},
    ocean: {cc: true, lineColor: "#7dd3fc", arrowUp: "#34d399", arrowDn: "#f87171", arrowFontColor: "#e0f2fe", strikeColor: "#38bdf8", gridColor: "#0c4a6e", axisColor: "#7dd3fc", tagText: "#082f49", fillAlpha: 28, strikeStyle: "dash", ghostColor: "#a78bfa"},
    ember: {cc: true, lineColor: "#fdba74", arrowUp: "#4ade80", arrowDn: "#fb7185", arrowFontColor: "#fff7ed", strikeColor: "#f97316", gridColor: "#431407", axisColor: "#fdba74", tagText: "#1c0a00", fillAlpha: 30, strikeStyle: "solid", ghostColor: "#c084fc"}
  };
  $("#s_cpreset").onchange = (e) => {
    const p = CP[e.target.value];
    if (!p) return;
    Object.assign(ST, p);
    ["lineColor","strikeColor","gridColor","axisColor","tagText","arrowUp","arrowDn","arrowFontColor"].forEach(k => {
      const el = $("#s_c_" + k); if (el && ST[k] != null) el.value = ST[k];
    });
    if ($("#s_ghostColor") && ST.ghostColor) $("#s_ghostColor").value = ST.ghostColor;
    if ($("#s_strikeStyle") && ST.strikeStyle) $("#s_strikeStyle").value = ST.strikeStyle;
    if ($("#s_n_fillAlpha") && ST.fillAlpha != null) $("#s_n_fillAlpha").value = ST.fillAlpha;
    if ($("#s_n_strikeWidth") && ST.strikeWidth != null) $("#s_n_strikeWidth").value = ST.strikeWidth;
    if ($("#s_cc")) $("#s_cc").checked = !!ST.cc;
    saveST(); applySettings(); toast("Chart preset applied: " + e.target.value);
  };
  visualBind("#s_bgurl", "bgUrl", e => e.value.trim()); visualBind("#s_bgdim", "bgDim", e => clamp(parseInt(e.value, 10) || 0, 0, 90)); visualBind("#s_bgblur", "bgBlur", e => clamp(parseInt(e.value, 10) || 0, 0, 20));
  visualBind("#s_bgfit", "bgFit", e => e.value); visualBind("#s_calpha", "cardAlpha", e => clamp(parseInt(e.value, 10) || 100, 30, 100)); visualBind("#s_fps", "fps", e => parseInt(e.value, 10) || 30);
  $("#s_bgurl").value = ST.bgUrl || ""; $("#s_bgdim").value = ST.bgDim; $("#s_bgblur").value = ST.bgBlur; $("#s_bgfit").value = ST.bgFit || "cover"; $("#s_calpha").value = ST.cardAlpha; $("#s_fps").value = String(ST.fps || 30);
  $("#s_bgclear").onclick = () => { try { localStorage.removeItem(BGKEY); } catch (e) {} ST.bgUrl = ""; $("#s_bgurl").value = ""; saveST(); applyLook(); toast("Backdrop removed"); };
  $("#s_bgfile").onchange = (e) => {
    const f = e.target.files[0]; if (!f) return; const rd = new FileReader();
    rd.onload = () => {
      const done = (u) => { try { localStorage.setItem(BGKEY, u); applyLook(); toast("Backdrop set"); } catch (x) { toast("Too big to store. Try a smaller image or paste a link."); } };
      if (f.type === "image/gif") return rd.result.length > 2e6 ? toast("That GIF is over about 1.5 MB. Use a smaller one or paste a link.") : done(rd.result);
      const im = new Image(); im.onerror = () => toast("Could not read that backdrop image"); im.onload = () => { const k = Math.min(1, 1280 / Math.max(im.width, im.height)), c = document.createElement("canvas"); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); done(c.toDataURL("image/jpeg", 0.82)); }; im.src = rd.result;
    }; rd.readAsDataURL(f);
  };
  visualBind("#s_strike", "chartStrike", e => e.checked); visualBind("#s_grid", "chartGrid", e => e.checked); visualBind("#s_markers", "chartMarkers", e => e.checked);
  visualBind("#s_chartwidth", "chartWidth", e => clamp(parseFloat(e.value) || 2, 1, 4));
  visualBind("#s_chartheight", "chartHeight", e => clamp(parseInt(e.value, 10) || 300, 180, 520));
  if ($("#s_kalshiMode")) { $("#s_kalshiMode").value = kalshiMode(); $("#s_kalshiMode").onchange = (e) => setKalshiMode(e.target.value); }
  // v47 quote-proxy choice: Off / Supabase / Home WiFi. Routing itself is in
  // the fetch wrapper; this only persists mode + per-mode URLs and tests health.
  (function quoteProxyUI() {
    const field = $("#s_quoteProxyUrl"), box = $("#qpBox"); if (!field || !box) return;
    const result = $("#s_qpResult"), testBtn = $("#s_qpTest"), urlRow = $("#qpUrlRow");
    const slotKey = (m) => m === "supabase" ? "quoteProxyUrlSupabase" : "quoteProxyUrlHome";
    const PLACE = {supabase: "https://your-project.supabase.co/functions/v1/kalshi-quote-proxy",
                   home: "https://your-tablet.your-tailnet.ts.net"};
    const render = () => {
      const mode = ST.quoteProxyMode;
      box.querySelectorAll("[data-qpmode]").forEach((b) => {
        const on = b.dataset.qpmode === mode;
        b.classList.toggle("on", on); b.setAttribute("aria-checked", on ? "true" : "false");
      });
      box.querySelectorAll("[data-qppanel]").forEach((pn) => { pn.hidden = pn.dataset.qppanel !== mode; });
      urlRow.hidden = mode === "off";
      if (mode !== "off") { field.placeholder = PLACE[mode]; field.value = ST[slotKey(mode)] || ""; }
    };
    const applyUrl = (v, quiet) => {
      const mode = ST.quoteProxyMode;
      if (mode !== "off") ST[slotKey(mode)] = v;
      ST.quoteProxyUrl = mode === "off" ? "" : v;
      field.value = v; saveST();
      if (window.__lpQuoteProxy) window.__lpQuoteProxy.reset();
      if (!quiet) toast(v && mode !== "off" ? "Quote proxy on — public quotes bypass Cloudflare, Worker is fallback"
                                             : "Quote proxy off — quotes via Cloudflare Worker");
      lastKalshiAt = 0; loadKalshi(true);
    };
    box.querySelectorAll("[data-qpmode]").forEach((b) => { b.onclick = () => {
      const next = b.dataset.qpmode; if (next === ST.quoteProxyMode) return;
      // Keep whatever is typed in the current mode's slot before switching.
      if (ST.quoteProxyMode !== "off") {
        const v = window.__lpQuoteProxy ? window.__lpQuoteProxy.valid(field.value) : null;
        if (v !== null) ST[slotKey(ST.quoteProxyMode)] = v;
      }
      ST.quoteProxyMode = next;
      result.textContent = ""; result.className = "qp-result tiny";
      applyUrl(next === "off" ? "" : (ST[slotKey(next)] || ""), true);
      render();
      toast(next === "off" ? "Quote proxy off — quotes via Cloudflare Worker"
            : next === "supabase" ? "Supabase proxy selected — paste the function URL, then Test"
                                  : "Home WiFi proxy selected — paste your tunnel URL, then Test");
    }; });
    field.onchange = (e) => {
      const v = window.__lpQuoteProxy ? window.__lpQuoteProxy.valid(e.target.value) : null;
      if (v === null) { e.target.value = ST[slotKey(ST.quoteProxyMode)] || "";
        result.textContent = "That URL won't work — it must be a public HTTPS address (no localhost or 192.168… WiFi IP).";
        result.className = "qp-result tiny bad";
        return toast("Quote proxy must be a public HTTPS URL (no localhost/private hosts)"); }
      result.textContent = ""; result.className = "qp-result tiny";
      applyUrl(v);
    };
    if (testBtn) testBtn.onclick = async () => {
      const raw = field.value.trim();
      const v = window.__lpQuoteProxy ? window.__lpQuoteProxy.valid(raw) : null;
      const show = (msg, cls) => { result.textContent = msg; result.className = "qp-result tiny " + cls; };
      if (!raw) return show("Paste your proxy URL first, then tap Test.", "bad");
      if (v === null) return show("That URL won't work — it must be a public HTTPS address (no localhost or 192.168… WiFi IP).", "bad");
      testBtn.disabled = true; testBtn.textContent = "Testing…";
      show("Checking your proxy…", "");
      let out;
      try {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8000);
        let res;
        try { res = await fetch(v, {method: "GET", headers: {"Accept": "application/json"}, signal: ctl.signal}); }
        finally { clearTimeout(timer); }
        let json = null; try { json = await res.clone().json(); } catch (e) {}
        out = window.__lpProxyTestResult({status: res.status, json, mode: ST.quoteProxyMode});
      } catch (e) {
        out = window.__lpProxyTestResult({error: e && e.name === "AbortError" ? "timeout" : "network", mode: ST.quoteProxyMode});
      }
      testBtn.disabled = false; testBtn.textContent = "Test";
      show(out.message, out.ok ? "good" : "bad");
      if (out.ok) { applyUrl(v, true); if (window.__lpQuoteProxy) window.__lpQuoteProxy.reset();
        toast("Quote proxy works — quotes will use it, Worker is fallback"); }
    };
    render();
  })();
  $("#s_calls").checked = ST.showCalls; $("#s_pat").checked = ST.showPat; $("#s_board").checked = ST.showBoard; $("#s_tell").checked = ST.showTell; $("#s_edge").value = ST.minEdge; $("#s_look").value = ST.look; $("#s_minn").value = ST.minN;
  $("#s_conf").checked = ST.confirmSell; $("#s_vib").checked = ST.vibrate; $("#s_wake").checked = ST.wake; $("#s_bal").value = ST.startBal;
  const box = $("#s_pats");
  for (const P of PATS) {
    const l = document.createElement("label"); l.className = "srow";
    const t = document.createElement("span"); t.textContent = P.name; const sm = document.createElement("small"); sm.textContent = P.chart ? "Chart shape" : "Candle / indicator"; t.appendChild(sm);
    const c = document.createElement("input"); c.type = "checkbox"; c.className = "sw"; c.checked = ST.pats[P.id] !== false;
    c.onchange = () => { ST.pats[P.id] = c.checked; saveST(); applySettings(); };
    l.append(t, c); box.appendChild(l);
  }
  const bind = (id, key, get) => { $(id).onchange = () => { ST[key] = get($(id)); if (key === "localModel") ST.localModelExplicit = true; if (key === "localModelOverlay") ST.localModelOverlayExplicit = true; saveST(); applySettings(); if (key === "wake") { if (ST.wake) wake(); else if (wl && wl.release) wl.release().catch(() => {}); } }; };
  bind("#s_calls", "showCalls", (e) => e.checked); bind("#s_pat", "showPat", (e) => e.checked);
  bind("#s_realisticFills", "realisticFills", (e) => e.checked);
  bind("#s_slipC", "slipC", (e) => clamp(parseInt(e.value, 10) || 0, 0, 5));
  $("#s_realisticFills").checked = ST.realisticFills !== false;
  $("#s_slipC").value = ST.slipC != null ? ST.slipC : 1;
  bind("#s_board", "showBoard", (e) => e.checked); bind("#s_tell", "showTell", (e) => e.checked); bind("#s_edge", "minEdge", (e) => clamp(parseFloat(e.value) || 3, 0.5, 15)); bind("#s_amax", "autoMax", (e) => clamp(parseInt(e.value, 10) || 1, 1, 12));
  bind("#s_adip", "autoDip", (e) => clamp(parseInt(e.value, 10) || 0, 0, 20));
  bind("#s_acool", "autoCooldown", (e) => clamp(parseInt(e.value, 10) || 0, 0, 300));
  bind("#s_amin", "autoMinLeft", (e) => clamp(parseInt(e.value, 10) || 45, 10, 300));
  bind("#s_amode", "autoMode", (e) => e.value); bind("#s_asl", "autoSL", (e) => clamp(parseInt(e.value, 10) || 0, 0, 60)); bind("#s_atrail", "autoTrail", (e) => clamp(parseInt(e.value, 10) || 0, 0, 60)); bind("#s_atrailSteps", "autoTrailSteps", (e) => clamp(parseInt(e.value, 10) || 0, 0, 10));
  bind("#s_freeside", "freeSide", (e) => e.value); bind("#s_freedelay", "freeDelay", (e) => clamp(parseInt(e.value, 10) || 0, 0, 800)); bind("#s_dipwait", "autoDipWait", (e) => clamp(parseInt(e.value, 10) || 0, 0, 600));
  $("#s_freeside").value = ST.freeSide || "lean"; $("#s_freedelay").value = ST.freeDelay || 0; $("#s_dipwait").value = ST.autoDipWait != null ? ST.autoDipWait : 45;
  bind("#s_arev", "autoRev", (e) => clamp(parseFloat(e.value) || 0, 0, 5000)); bind("#s_atp", "autoTP", (e) => clamp(parseInt(e.value, 10) || 0, 0, 60)); bind("#s_atrend", "autoTrendMin", (e) => clamp(parseInt(e.value, 10) || 3, 1, 15));
  bind("#s_alate", "autoLateSec", (e) => clamp(parseInt(e.value, 10) || 150, 30, 600)); bind("#s_alprob", "autoLateProb", (e) => clamp(parseFloat(e.value) || 80, 55, 99)); bind("#s_aguardz", "autoGuardZ", (e) => clamp(parseFloat(e.value) || 0, 0, 3));
  bind("#s_aguard", "autoGuard", (e) => e.checked); bind("#s_astopw", "autoStopWait", (e) => e.checked); bind("#s_uhist", "useHist", (e) => e.checked);
  [["#s_amode", "autoMode"], ["#s_asl", "autoSL"], ["#s_atrail", "autoTrail"], ["#s_atrailSteps", "autoTrailSteps"], ["#s_arev", "autoRev"], ["#s_atp", "autoTP"], ["#s_atrend", "autoTrendMin"], ["#s_alate", "autoLateSec"], ["#s_alprob", "autoLateProb"], ["#s_aguardz", "autoGuardZ"]].forEach(([i, k]) => { $(i).value = ST[k]; });
  [["#s_aguard", "autoGuard"], ["#s_astopw", "autoStopWait"], ["#s_uhist", "useHist"]].forEach(([i, k]) => { $(i).checked = ST[k] !== false; });
  bind("#s_autoTiming", "autoTiming", (e) => ["early","balanced","late"].includes(e.value) ? e.value : "balanced");
  bind("#s_autoMinLeftGuard", "autoMinLeftGuard", (e) => clamp(parseInt(e.value, 10) || 45, 10, 300));
  bind("#s_autoAiMode", "autoAiMode", (e) => ["off","confirm","veto","required"].includes(e.value) ? e.value : "off");
  bind("#s_autoAiConf", "autoAiConf", (e) => clamp(parseFloat(e.value) || 60, 0, 100));
  bind("#s_autoAiAccGate", "autoAiAccGate", (e) => e.checked);
  bind("#s_autoAiAccMin", "autoAiAccMin", (e) => clamp(parseFloat(e.value) || 45, 0, 100));
  bind("#s_autoAiAccN", "autoAiAccN", (e) => clamp(parseInt(e.value, 10) || 5, 1, 50));
  $("#s_autoAiMode").value = ST.autoAiMode || "off"; $("#s_autoAiConf").value = ST.autoAiConf != null ? ST.autoAiConf : 60;
  $("#s_autoAiAccGate").checked = ST.autoAiAccGate !== false;
  $("#s_autoAiAccMin").value = ST.autoAiAccMin != null ? ST.autoAiAccMin : 45; $("#s_autoAiAccN").value = ST.autoAiAccN != null ? ST.autoAiAccN : 5;
  bind("#s_aminpw", "autoMinPw", (e) => clamp(parseFloat(e.value) || 0, 0, 95)); bind("#s_astake", "autoStakePct", (e) => clamp(parseFloat(e.value) || 0, 0, 50)); bind("#s_spcts", "stakePcts", (e) => e.value.replace(/[^0-9.,]/g, "")); bind("#s_sdyn", "stakeDyn", (e) => e.checked); $("#s_spcts").value = ST.stakePcts || "1,2,5,10"; $("#s_sdyn").checked = ST.stakeDyn !== false; bind("#s_ucal", "useCalib", (e) => e.checked); bind("#s_wrongCandles", "showWrongCandles", (e) => e.checked); bind("#s_forecastGrades", "showForecastGrades", (e) => e.checked); bind("#s_showForecaster", "showForecaster", (e) => e.checked); bind("#s_localModel", "localModel", (e) => e.checked); bind("#s_localModelOverlay", "localModelOverlay", (e) => e.checked);
  bind("#s_localModelSens", "localModelSensitivity", (e) => clamp(parseFloat(e.value) || 1, 0.7, 1.4));
  bind("#s_localModelCap", "localModelBlendCap", (e) => clamp(parseFloat(e.value) || 0, 0, 50));
  bind("#s_localModelConf", "localModelMinConf", (e) => clamp(parseFloat(e.value) || 60, 50, 95));
  [["#s_localModelSens", "localModelSensitivity"], ["#s_localModelCap", "localModelBlendCap"],
   ["#s_localModelConf", "localModelMinConf"]].forEach(([id, key]) => {
    $(id).addEventListener("input", () => {
      ST[key] = parseFloat($(id).value); saveST();
      if (window.__lpLocalModel) window.__lpLocalModel.syncControls();
    });
  });
  $("#s_localModelReset").onclick = () => {
    if (confirm("Reset local model grading history? Gate progress (n/100) restarts.") &&
        window.__lpLocalModel) window.__lpLocalModel.resetHistory();
  }; bind("#s_chartLabels", "chartLabels", (e) => e.value);
  $("#s_aminpw").value = ST.autoMinPw; $("#s_astake").value = ST.autoStakePct; $("#s_ucal").checked = ST.useCalib !== false; $("#s_wrongCandles").checked = ST.showWrongCandles !== false; const fgEl = $("#s_forecastGrades"); if (fgEl) fgEl.checked = ST.showForecastGrades !== false; $("#s_chartLabels").value = ST.chartLabels || "full";
  bind("#s_wcThreshold", "wcThreshold", (e) => clamp(parseFloat(e.value) || 0.05, 0.01, 0.5));
  bind("#s_learnCandles", "learnCandles", (e) => e.checked);
  bind("#s_learnHalf", "learnHalf", (e) => clamp(parseInt(e.value, 10) || 8, 1, 50));
  bind("#s_chartLabels", "chartLabels", (e) => e.value);
  $("#s_wcThreshold").value = ST.wcThreshold != null ? ST.wcThreshold : 0.05;
  $("#s_learnCandles").checked = ST.learnCandles !== false;
  $("#s_learnHalf").value = ST.learnHalf != null ? ST.learnHalf : 8;
  $("#s_apreset").onchange = (e) => { const p = PRESETS[e.target.value]; if (p && confirm("Apply the " + e.target.value + " preset? It overwrites your auto trader settings and reloads the app.")) { Object.assign(ST, p); saveST(); setTimeout(() => location.reload(), 200); } else e.target.value = ""; };
  $("#s_mtrain").onclick = () => { loadHist(); setTimeout(() => { memStatus(); const c = calib(); toast("Rebuilt from " + WH2.n + " windows and " + c.n + " auto bets"); }, 500); };
  $("#s_mrw").onclick = () => memReset("win"); $("#s_mrc").onclick = () => memReset("cal"); $("#s_mrp").onclick = () => memReset("pat"); $("#s_mra").onclick = () => memReset("all");
  histStatus(); memStatus();
  $("#s_amax").value = ST.autoMax; $("#s_adip").value = ST.autoDip != null ? ST.autoDip : 2;
  $("#s_acool").value = ST.autoCooldown != null ? ST.autoCooldown : 25; $("#s_amin").value = ST.autoMinLeft != null ? ST.autoMinLeft : 45;
  $("#autoOn").checked = ST.auto; $("#s_wcard").checked = ST.showWhale; $("#s_whale").value = ST.whale;
  bind("#s_wcard", "showWhale", (e) => e.checked); bind("#s_whale", "whale", (e) => clamp(parseFloat(e.value) || 500000, 100000, 1e8));
  $("#autoOn").onchange = () => { ST.auto = $("#autoOn").checked; autoJournalWrite(ST.auto ? "turned on by you" : "turned off by you"); saveST(); lastAn = 0; lastTell = 0; syncAutoUI(); try { renderAuto(nowS()); } catch (e) { logErr("auto-card", e); } toast(ST.auto ? "Auto trader ON (paper money)" : "Auto trader OFF"); };
  bind("#s_look", "look", (e) => e.value); bind("#s_minn", "minN", (e) => clamp(parseInt(e.value, 10) || 8, 3, 40));
  bind("#s_conf", "confirmSell", (e) => e.checked); bind("#s_vib", "vibrate", (e) => e.checked); bind("#s_wake", "wake", (e) => e.checked);
  bind("#s_bal", "startBal", (e) => clamp(parseFloat(e.value) || 1000, 100, 1e7));
  $("#s_rlOn").checked = !!ST.dailyLossOn; $("#s_rlAmt").value = ST.dailyLossLimit || 50;
  $("#s_tradeCooldownOn").checked = ST.tradeCooldownOn !== false; $("#s_activeLimitOn").checked = ST.activeTradeLimitOn !== false;
  $("#s_maxOpen").value = ST.maxOpenPos || 0; $("#s_streakN").value = ST.lossStreakN || 0; $("#s_streakMin").value = ST.lossStreakMin || 15;
  bind("#s_rlOn", "dailyLossOn", (e) => e.checked);
  bind("#s_rlAmt", "dailyLossLimit", (e) => clamp(parseFloat(e.value) || 50, 5, 1e6));
  bind("#s_tradeCooldownOn", "tradeCooldownOn", (e) => e.checked);
  bind("#s_activeLimitOn", "activeTradeLimitOn", (e) => e.checked);
  bind("#s_maxOpen", "maxOpenPos", (e) => clamp(parseInt(e.value, 10) || 0, 0, 20));
  bind("#s_streakN", "lossStreakN", (e) => clamp(parseInt(e.value, 10) || 0, 0, 10));
  bind("#s_streakMin", "lossStreakMin", (e) => clamp(parseInt(e.value, 10) || 15, 1, 120));
  $("#resetBoard").onclick = () => { if (confirm("Clear the live pattern and whale records?")) { PB.stats = {}; PB.pend = []; PB.seen = {}; savePB(); WH.stats = {buy: {w: 0, l: 0}, sell: {w: 0, l: 0}}; WH.pend = []; saveWH(); lastAn = 0; toast("Live records cleared"); } };
  $("#export").onclick = exportCsv;
  applySettings();
})();

$("#s_colorreset").onclick = () => {
  ST.upColor = "#2ee59d"; ST.dnColor = "#ff5a5f"; ST.accentColor = "#f7931a";
  $("#s_upcolor").value = ST.upColor; $("#s_dncolor").value = ST.dnColor; $("#s_accent").value = ST.accentColor;
  saveST(); applyVisualSettings(); toast("Colours reset");
};
// ---- expanded module / color settings wiring ----
(function extraSettings() {
  const g = (id) => $(id);
  const setCheck = (id, key, defTrue) => {
    const el = g(id); if (!el) return;
    el.checked = defTrue ? ST[key] !== false : !!ST[key];
    el.onchange = () => { ST[key] = el.checked; if (key === "localModel") ST.localModelExplicit = true; if (key === "localModelOverlay") ST.localModelOverlayExplicit = true; saveST(); applySettings(); };
  };
  const setNum = (id, key, lo, hi, def) => {
    const el = g(id); if (!el) return;
    el.value = ST[key] != null ? ST[key] : def;
    el.onchange = () => { ST[key] = clamp(parseFloat(el.value) || def, lo, hi); saveST(); applySettings(); };
  };
  const setColor = (id, key, def) => {
    const el = g(id); if (!el) return;
    el.value = ST[key] || def;
    el.onchange = () => { ST[key] = el.value; saveST(); applyVisualSettings(); };
  };

  setCheck("#s_showAuto", "showAuto", true);
  setCheck("#s_showCoach", "showCoach", true);
  setCheck("#s_showAI", "showAI", true);
  setCheck("#s_localModel", "localModel", true);
  setCheck("#s_localModelOverlay", "localModelOverlay", true);
  $("#s_localModelSens").value = ST.localModelSensitivity != null ? ST.localModelSensitivity : 1;
  $("#s_localModelCap").value = ST.localModelBlendCap != null ? ST.localModelBlendCap : 25;
  $("#s_localModelConf").value = ST.localModelMinConf != null ? ST.localModelMinConf : 60;
  if (window.__lpLocalModel) window.__lpLocalModel.syncControls();
  setCheck("#s_compactMod", "compactMod", false);
  setCheck("#s_startCollapsed", "startCollapsed", false);
  setCheck("#s_patConf", "patConf", true);
  setCheck("#s_showKdiff", "showKdiff", true);
  setCheck("#s_autoTape", "autoTape", true);
  setCheck("#s_whaleChips", "whaleChips", true);
  setCheck("#s_crosshair", "crosshair", true);
  setCheck("#s_winShade", "winShade", true);
  setCheck("#s_ocMarks", "ocMarks", true);
  setCheck("#s_uiCustom", "uiCustom", false);
  setCheck("#s_reduceMotion", "reduceMotion", false);

  setColor("#s_c_candleUp", "candleUp", "#2ee59d");
  setColor("#s_c_candleDn", "candleDn", "#ff5a5f");
  setColor("#s_c_winShade", "winShadeColor", "#8593a3");
  setColor("#s_c_crosshair", "crosshairColor", "#ffffff");
  setColor("#s_c_bg", "bgColor", "#0b0f14");
  setColor("#s_c_card", "cardColor", "#151d27");
  setColor("#s_c_txt", "txtColor", "#e8eef5");
  setColor("#s_c_mut", "mutColor", "#8593a3");
  setColor("#s_c_border", "borderColor", "#1c2733");
  setColor("#s_c_side", "sideColor", "#111820");
  setColor("#s_c_btnUp", "btnUpColor", "#2ee59d");
  setColor("#s_c_btnDn", "btnDnColor", "#ff5a5f");

  const modCards = ["#callCard","#tellCard","#coachCard","#aiCard","#autoCard","#patCard","#boardCard","#whaleCard"];
  const setAllMods = (on) => {
    ST.showCalls = ST.showTell = ST.showPat = ST.showBoard = ST.showWhale = ST.showAuto = ST.showCoach = ST.showAI = on;
    ["#s_calls","#s_tell","#s_pat","#s_board","#s_wcard","#s_showAuto","#s_showCoach","#s_showAI"].forEach(id => { const e = g(id); if (e) e.checked = on; });
    saveST(); applySettings(); toast(on ? "All modules enabled" : "All modules hidden");
  };
  if (g("#s_modAllOn")) g("#s_modAllOn").onclick = () => setAllMods(true);
  if (g("#s_modAllOff")) g("#s_modAllOff").onclick = () => setAllMods(false);
  if (g("#s_modExpandAll")) g("#s_modExpandAll").onclick = () => {
    modCards.forEach(id => {
      const c = g(id); if (!c) return;
      c.classList.remove("collapsed");
      ST.collapsed[c.id] = false;
      const b = c.querySelector(".module-toggle");
      if (b) { b.textContent = "Collapse"; b.setAttribute("aria-expanded", "true"); }
    });
    saveST();
    try { window.dispatchEvent(new CustomEvent("lp-modules-collapsed", {detail: {collapsed: false}})); } catch (e) {}
  };
  if (g("#s_modCollapseAll")) g("#s_modCollapseAll").onclick = () => {
    modCards.forEach(id => {
      const c = g(id); if (!c) return;
      c.classList.add("collapsed");
      ST.collapsed[c.id] = true;
      const b = c.querySelector(".module-toggle");
      if (b) { b.textContent = "Expand"; b.setAttribute("aria-expanded", "false"); }
    });
    saveST();
    try { window.dispatchEvent(new CustomEvent("lp-modules-collapsed", {detail: {collapsed: true}})); } catch (e) {}
  };

  if (g("#s_chartColorReset")) g("#s_chartColorReset").onclick = () => {
    Object.assign(ST, {
      lineColor: "#ffffff", strikeColor: "#f7931a", gridColor: "#1c2733", axisColor: "#8593a3",
      tagText: "#081018", arrowUp: "#2ee59d", arrowDn: "#ff5a5f", arrowFontColor: "#ffffff",
      ghostColor: "#b388ff", candleUp: "#2ee59d", candleDn: "#ff5a5f",
      winShadeColor: "#8593a3", crosshairColor: "#ffffff", cc: false
    });
    ["lineColor","strikeColor","gridColor","axisColor","tagText","arrowUp","arrowDn","arrowFontColor"].forEach(k => {
      const e = g("#s_c_" + k); if (e) e.value = ST[k];
    });
    if (g("#s_ghostColor")) g("#s_ghostColor").value = ST.ghostColor;
    if (g("#s_c_candleUp")) g("#s_c_candleUp").value = ST.candleUp;
    if (g("#s_c_candleDn")) g("#s_c_candleDn").value = ST.candleDn;
    if (g("#s_c_winShade")) g("#s_c_winShade").value = ST.winShadeColor;
    if (g("#s_c_crosshair")) g("#s_c_crosshair").value = ST.crosshairColor;
    if (g("#s_cc")) g("#s_cc").checked = false;
    saveST(); applyVisualSettings(); toast("Chart colours reset");
  };

  if (g("#s_uiColorReset")) g("#s_uiColorReset").onclick = () => {
    ST.bgColor = ST.cardColor = ST.txtColor = ST.mutColor = ST.borderColor = ST.sideColor = "";
    ST.btnUpColor = ST.btnDnColor = ""; ST.uiCustom = false;
    if (g("#s_uiCustom")) g("#s_uiCustom").checked = false;
    saveST(); applyVisualSettings(); toast("UI colours reset to theme");
  };

  // Chart presets are unified in buildSettings() above.
})();

// settings: collapsible categories, cone options, history export
$("#s_cone").checked = ST.showCone !== false; $("#s_cone").onchange = () => { ST.showCone = $("#s_cone").checked; saveST(); };
const phEl = $("#s_predhist"); if (phEl) { phEl.checked = ST.predHist !== false; phEl.onchange = () => { ST.predHist = phEl.checked; saveST(); dirty = true; }; }
const predCandEl = $("#s_predcand"), legendPredEl = $("#legendPred");
if (predCandEl) {
  predCandEl.checked = ST.showPred !== false;
  if (legendPredEl) legendPredEl.hidden = !predCandEl.checked;
  predCandEl.onchange = () => {
    ST.showPred = predCandEl.checked;
    if (legendPredEl) legendPredEl.hidden = !predCandEl.checked;
    saveST(); dirty = true;
  };
}
$("#s_tilt").value = ST.tilt != null ? ST.tilt : 0.5; $("#s_tilt").onchange = () => { ST.tilt = clamp(parseFloat($("#s_tilt").value) || 0, 0, 1); saveST(); };
$("#s_saw").checked = ST.showSaw !== false; $("#s_saw").onchange = () => { ST.showSaw = $("#s_saw").checked; saveST(); };
$("#s_blend").checked = ST.patBlend !== false; $("#s_blend").onchange = () => { ST.patBlend = $("#s_blend").checked; saveST(); lastAn = 0; };
window.__lpExportWindows = (fmt) => {
  if (!HDB.db) { toast("History not ready"); return; }
  const rq = HDB.db.transaction("windows").objectStore("windows").getAll();
  rq.onsuccess = () => { const rows = (rq.result || []).sort((x, y) => (x.close || 0) - (y.close || 0));
    let blob, name;
    if (fmt === "csv") { const head = "close,close_iso,strike,end,up,sigma,src,path_points,path\n";
      const body = rows.map(w => [w.close, w.close ? new Date(w.close * 1000).toISOString() : "", w.strike ?? "", w.end ?? "", w.up ?? "", w.sigma ?? "", w.src ?? "", Array.isArray(w.path) ? w.path.filter(v => v != null).length : 0, Array.isArray(w.path) ? '"' + w.path.map(v => v == null ? "" : v).join(";") + '"' : ""].join(",")).join("\n");
      blob = new Blob([head + body], {type: "text/csv"}); name = "btc15-saved-windows.csv";
    } else { blob = new Blob([JSON.stringify({exportedAt: new Date().toISOString(), count: rows.length, windows: rows}, null, 2)], {type: "application/json"}); name = "btc15-saved-windows.json"; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast("Exported " + rows.length + " saved windows"); };
};
$("#exportHist").onclick = () => window.__lpExportWindows("json");
window.__lpImportWindows = async (file) => {
  if (!file || !HDB.db) { toast("History not ready"); return; }
  try {
    const text = await file.text(); let rows = [];
    if (/\.csv$/i.test(file.name) || text.trimStart().startsWith("close,")) {
      const lines = text.trim().split(/\r?\n/).slice(1);
      rows = lines.map(l => { const p = l.split(","); const pathRaw = (p.slice(8).join(",") || "").replace(/^"|"$/g, "");
        return {close: +p[0], strike: +p[2] || null, end: +p[3] || null, up: p[4] === "" ? null : +p[4], sigma: +p[5] || null, src: p[6] || "import",
          path: pathRaw ? pathRaw.split(";").map(v => v === "" ? null : +v) : null}; });
    } else { const j = JSON.parse(text); rows = Array.isArray(j) ? j : (j.windows || j.windowHistory || []); }
    const clean = rows.filter(w => w && isFinite(+w.close) && +w.close > 0).map(w => ({...w, close: Math.round(+w.close),
      strike: +w.strike || null, end: +w.end || null, up: (w.up === 1 || w.up === true) ? 1 : (w.up === 0 || w.up === false) ? 0 : (w.end != null && w.strike != null ? (+w.end >= +w.strike ? 1 : 0) : null),
      path: Array.isArray(w.path) ? w.path.map(v => v == null ? null : +v) : (typeof w.path === "string" ? (() => { try { return JSON.parse(w.path); } catch (e) { return null; } })() : null),
      src: w.src || "import"}));
    if (!clean.length) { toast("No valid windows in that file"); return; }
    const existing = new Map(WH2.rows.map(w => [w.close, w])); let added = 0, updated = 0;
    const tx = HDB.db.transaction("windows", "readwrite"), store = tx.objectStore("windows");
    for (const w of clean) { const old = existing.get(w.close);
      const oldPts = old && Array.isArray(old.path) ? old.path.filter(v => v != null).length : 0;
      const newPts = Array.isArray(w.path) ? w.path.filter(v => v != null).length : 0;
      if (!old) added++; else if (newPts > oldPts || (w.end && !old.end)) updated++; else continue;
      store.put(old ? {...old, ...w, path: newPts >= oldPts ? w.path : old.path} : w); }
    tx.oncomplete = () => { loadHist(); toast("Imported windows: " + added + " new, " + updated + " updated"); };
    tx.onerror = () => toast("Import failed: storage error");
  } catch (e) { toast("Import failed: " + (e.message || e)); }
};
if ($("#exportForecast")) $("#exportForecast").onclick = () => {
  const payload = {
    exportedAt: new Date().toISOString(), url: location.href,
    calibration: forecastCalibration(),
    savedWindows: WH2.rows.length,
    usablePathWindows: WH2.rows.filter(w => Array.isArray(w.path) && w.path.filter(v => v != null).length >= 12).length,
    preservedForecasts: PRED_HIST, forecastScores: PRED_SCORES, snapCalibration: snapCalibration(),
    currentForecast: PRED, liveRemainderForecast: LIVE_REMAINDER,
    windowHistory: WH2.rows
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], {type: "application/json"}));
  a.download = "btc15-forecast-data.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast("Exported forecast data");
};
(function recorder() {
  const TK = "btc15_rec_token", st = $("#s_rstat");
  const api = (p, o = {}) => fetch("/api/" + p, Object.assign({headers: {Authorization: "Bearer " + (localStorage.getItem(TK) || ""), "Content-Type": "application/json"}}, o))
    .then((r) => { if (!r.ok) throw new Error(r.status === 401 ? "Wrong token" : r.status === 404 ? "Recorder not available on this address" : window.__lpErr(r.status, "Recorder")); return r.json(); });
  const cloudTgl = $("#s_cloudRec");
  if (cloudTgl) { cloudTgl.checked = cloudRecOn();
    cloudTgl.onchange = () => { ST.cloudRecSync = cloudTgl.checked; saveST(); refresh(); }; }
  async function refresh() {
    if (!cloudRecOn()) { st.textContent = "Cloud recorder sync off — local recording + windows sync active in app (no Worker polling). Turn on above to pull cloud windows."; return; }
    if (!(localStorage.getItem(TK) || "").trim()) { st.textContent = "Set recorder access token to enable sync."; return; }
    try { const s = await api("status"); $("#s_rec").checked = s.on; st.textContent = (s.on ? "Recording" : "Off") + " · " + s.windows + " windows saved" + (s.lastTick ? " · last price " + new Date(s.lastTick * 1000).toLocaleTimeString() : ""); }
    catch (e) { st.textContent = e.message; }
  }
  $("#s_rtok").value = localStorage.getItem(TK) || "";
  $("#s_rtok").onchange = () => { localStorage.setItem(TK, $("#s_rtok").value.trim()); refresh(); };
  $("#s_rec").onchange = async () => { try { await api("recording", {method: "POST", body: JSON.stringify({on: $("#s_rec").checked})}); } catch (e) { toast(e.message); } refresh(); };
  $("#s_rsync").onclick = async (ev) => {
    try {
      if (!HDB.db) throw new Error("History not ready");
      const since = +localStorage.getItem("btc15_rec_since") || 0, rows = await api("windows?since=" + since);
      const tx = HDB.db.transaction("windows", "readwrite"), store = tx.objectStore("windows");
      let synced = 0, skipped = 0;
      for (const w of rows) { try { let path = null; if (w.path) path = typeof w.path === "string" ? JSON.parse(w.path) : w.path; store.put({close: w.close, open: w.open, strike: w.strike, end: w.end, up: w.up, sigma: w.sigma ?? null, snap: w.snap ?? null, quote_up: w.quote_up ?? null, settle_avg: w.settle_avg ?? null, flags: w.flags ?? null, path, src: "worker"}); synced++; } catch(e) { skipped++; } }
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error || new Error("History sync failed")); tx.onabort = () => reject(tx.error || new Error("History sync aborted")); });
      if (rows.length) localStorage.setItem("btc15_rec_since", String(rows[rows.length - 1].close));
      if (ev && ev.isTrusted) toast("Synced " + synced + " windows" + (skipped ? " · skipped " + skipped : "")); loadHist(); if (ev && ev.isTrusted) refresh();
    } catch (e) {
      // Auto-sync failures stay silent (status line only); manual tap
      // gets one plain error. No repeated rate-limit toasts.
      st.textContent = e.message;
      if (ev && ev.isTrusted) toast(e.message);
    }
  };
  refresh();
})();
(function collapsibleSettings() {
  const set = document.querySelector("#settingsCard .set"); if (!set) return;
  ST.setOpen = ST.setOpen || {};
  const ICONS = {"Data feeds":"📡","Modules":"🧩","Signals":"🎯","Auto trader":"🤖","Whale watch":"🐋","Risk guardrails":"🛡️","Chart overlays":"📈","Chart style":"🎨","Chart colors":"🌈","Theme & UI colors":"🌓","Backdrop & performance":"🖼️","Behaviour":"⚙️","Recorder":"💾","Background trader (runs while app is closed)":"🌙","Kalshi Live API (real money)":"💵","Data":"🗂️"};
  [...set.querySelectorAll(":scope > .set-g")].forEach((h) => {
    const d = document.createElement("details"), s = document.createElement("summary"), name = h.textContent.trim();
    d.className = "set-cat"; d.dataset.setName = name;
    s.innerHTML = '<span class="set-ico" aria-hidden="true">' + (ICONS[name] || "•") + '</span><span class="set-name"></span><span class="set-chev" aria-hidden="true">›</span>';
    s.querySelector(".set-name").textContent = name; d.appendChild(s);
    let n = h.nextElementSibling;
    while (n && !n.classList.contains("set-g")) { const nx = n.nextElementSibling; d.appendChild(n); n = nx; }
    h.replaceWith(d); d.open = !!ST.setOpen[name];
    d.ontoggle = () => { if (window.__lpSetSearching) return; ST.setOpen[name] = d.open; saveST(); };
  });
})();

// ---------- AI Prediction API (OpenAI-compatible BYO endpoint) ----------
const AI = {busy: false, last: null, lastWindow: null, autoWindow: null, lastAutoAt: 0, err: ""};
function buildAiPrompt(m, now) {
  const activePats = (PS.res && PS.res.rows) ? PS.res.rows.filter(r => r.dir).map(r => r.name + " (" + (r.dir > 0 ? "UP" : "DOWN") + (r.hit != null ? ", " + Math.round(r.hit * 100) + "% hit" : "") + ")") : [];
  const mo = momentum();
  const bootEnd = PRED && PRED.candles && PRED.candles[14] ? PRED.candles[14].c : null;
  const snap = {
    asset: "BTC-USD",
    windowCloseInSec: Math.round(m.left),
    livePrice: +S.price.toFixed(2),
    strikePrice: +S.strike.toFixed(2),
    deltaFromStrike: +(S.price - S.strike).toFixed(2),
    modelProbUp: +m.p.toFixed(3),
    kalshiAskUpCents: askC("UP", m),
    kalshiAskDownCents: askC("DOWN", m),
    momentum: mo ? mo.tag + " (" + mo.z.toFixed(2) + " sigma)" : "unknown",
    activePatterns: activePats,
    whaleDir: WL.dir || "none",
    historicalSampleSize: WH2.n,
    savedWindowStats: (() => { try {
      const fc = forecastCalibration(), sc = snapCalibration();
      return {
        usableWindows: WH2.n,
        upRate: WH2.n ? +WH2.pUp.toFixed(3) : null,
        upAfterUp: WH2.pAfterUp != null ? +WH2.pAfterUp.toFixed(3) : null,
        upAfterDown: WH2.pAfterDn != null ? +WH2.pAfterDn.toFixed(3) : null,
        histPriorProbUp: histP() != null ? +histP().toFixed(3) : null,
        windowVolatilityPct: WH2.sig ? +(WH2.sig * Math.sqrt(900) * 100).toFixed(3) : null,
        forecastGraded: fc.n || 0,
        forecastDirectionHit: fc.hit != null ? +fc.hit.toFixed(3) : null,
        forecastPathErrorPct: fc.mae != null ? +(fc.mae * 100).toFixed(3) : null,
        forecastEndErrorPct: fc.endMae != null ? +(fc.endMae * 100).toFixed(3) : null,
        lastGradedPredEnd: fc.lastPredEnd != null ? +fc.lastPredEnd.toFixed(2) : null,
        lastGradedActualEnd: fc.lastActualEnd != null ? +fc.lastActualEnd.toFixed(2) : null,
        modelSnapshotN: sc.n || 0,
        modelSnapshotHit: sc.hit != null ? +sc.hit.toFixed(3) : null
      };
    } catch(e) { return null; } })(),
    aiMemory: (() => { try { return aiMemPromptMemory(); } catch (e) { return null; } })(),
    recentBootstrapForecast: PRED ? {
      direction: PRED.candles[14].c >= PRED.anchor ? "UP" : "DOWN",
      confidence: +PRED.confidence.toFixed(2),
      endPrice: bootEnd != null ? +bootEnd.toFixed(2) : null,
      method: PRED.method || null
    } : null
  };
  return "You are a quantitative BTC 15-minute binary contract analyst. Return ONLY valid JSON with keys: " +
    "\"call\" (\"UP\", \"DOWN\", or \"WAIT\"), " +
    "\"confidence\" (integer 0-100), " +
    "\"reason\" (max 25 words), " +
    "and optionally \"path\" (array of exactly 15 numbers = cumulative percent change from the live price to each successive 1-minute close of the next 15-minute window, e.g. [0.02, 0.05, -0.01, ...]; use small realistic BTC moves, typically within ±0.8%). " +
    "Prefer including path when you have a directional view — it is blended into the app's candle forecast. Snapshot: " + JSON.stringify(snap);
}
function renderAI() {
  const chip = $("#aiChip"), sub = $("#aiSub"), body = $("#aiBody"), state = $("#intAiState");
  const configured = !!(PROF.aiEndpoint && PROF.aiOn);
  if (state) state.textContent = !PROF.aiEndpoint ? "Not configured" : !PROF.aiOn ? "Configured (paused)" : AI.busy ? "Querying model…" : AI.err ? "Error: " + AI.err : "Ready (" + (PROF.aiModel || "default") + ")";
  if (!($("#modalAI") && $("#modalAI").classList.contains("open"))) {
    if ($("#aiEndpoint")) $("#aiEndpoint").value = PROF.aiEndpoint || "";
    if ($("#aiModel")) $("#aiModel").value = PROF.aiModel || "gpt-4o-mini";
    if ($("#aiApiKey")) $("#aiApiKey").value = PROF.aiApiKey || "";
    if ($("#aiOn")) $("#aiOn").checked = !!PROF.aiOn;
    if ($("#aiAutoPoll")) $("#aiAutoPoll").checked = !!PROF.aiAutoPoll;
    if ($("#aiBlendPath")) $("#aiBlendPath").checked = ST.aiBlendPath !== false;
  }
  if (!chip || !sub || !body) return;
  if (!configured) {
    chip.textContent = "OFF"; chip.className = "chip";
    sub.textContent = PROF.aiEndpoint ? "Paused · enable in Configure" : "Not configured · optional model boost";
    body.textContent = "Connect an OpenAI-compatible API endpoint in Plugins → AI Prediction API. When enabled, AI path/direction is blended into the bootstrap candle forecast.";
    return;
  }
  if (AI.busy) { chip.textContent = "…"; chip.className = "chip a"; sub.textContent = "Asking " + (PROF.aiModel || "model") + "…"; return; }
  if (AI.err) { chip.textContent = "ERR"; chip.className = "chip r"; sub.textContent = AI.err; return; }
  if (AI.last) {
    const c = AI.last.call;
    chip.textContent = c + " " + AI.last.confidence + "%";
    chip.className = "chip " + (c === "UP" ? "g" : c === "DOWN" ? "r" : "a");
    const blendNote = ST.aiBlendPath === false ? "blend off"
      : (AI.last.path ? "path → forecast" : (c === "WAIT" ? "no tilt" : "dir tilt → forecast"));
    const memSt = aiMemStats();
    const memNote = " · memory " + memSt.total + " calls" +
      (memSt.recentN ? " · AI " + memSt.recentRight + "/" + memSt.recentN + " right" : "") +
      (PRED && PRED.aiBlend ? " · blend " + Math.round(PRED.aiBlend.weight * 100) + "%" : "");
    sub.textContent = (PROF.aiModel || "AI") + " · " + agoT(nowS() - AI.last.at) + " · " + blendNote + memNote;
    body.textContent = AI.last.reason || (AI.last.path ? "Path received (" + AI.last.path.length + " minutes)." : "No reason returned.");
  } else {
    chip.textContent = "READY"; chip.className = "chip a";
    sub.textContent = PROF.aiModel || "Connected";
    body.textContent = "Click \"Ask AI Now\" to request a live prediction. A path (15 cumulative % moves) will be blended into the candle forecast when available.";
  }
}
function maybeAutoAskAI(now) {
  if (!PROF.aiOn || !PROF.aiAutoPoll || AI.busy || document.hidden) return;
  if (window.__lpIsLeader && !window.__lpIsLeader()) return; // one device/tab asks, not every open copy
  if (AI.autoWindow === S.close) return;
  if (AI.lastAutoAt && now - AI.lastAutoAt < 15) return;
  AI.autoWindow = S.close;
  AI.lastAutoAt = now;
  askAI(false);
}

// Runs an AI prediction against the configured endpoint. Tries the Worker proxy first
// so it keeps working even when the page is backgrounded/closed (Worker cron), then
// falls back to calling the endpoint directly from the client.
async function runAutoAI(now) {
  if (!PROF.aiOn || !PROF.aiAutoPoll || !PROF.aiEndpoint || document.hidden) return null;
  if (window.__lpIsLeader && !window.__lpIsLeader()) return null;
  if (AI.busy) return null;
  if (AI.autoWindow === S.close) return null;               // one call per 15-minute window
  if (AI.lastAutoAt && now - AI.lastAutoAt < 30) return null; // hard floor between calls
  const m = model(now);
  if (!m) return null;
  AI.autoWindow = S.close;
  AI.lastAutoAt = now;
  AI.busy = true;
  try {
    const data = await callAIViaWorker(m, now);
    if (data && data.err) { AI.err = data.err; return null; }
    if (!data || !data.call) return null;
    applyAiResultToForecast(data, false);
    return AI.last;
  } catch (_) { return null; }
  finally { AI.busy = false; renderAI(); }
}
function applyAiResultToForecast(parsed, manual) {
  const call = ["UP", "DOWN", "WAIT"].includes(String(parsed.call || "").toUpperCase()) ? String(parsed.call).toUpperCase() : "WAIT";
  const rawPath = parseAiPath(parsed);
  // Smooth successive AI paths within the same window (EMA 50/50 with the
  // previous stored call) so each Ask nudges instead of whipsawing.
  const prevSameWindow = AI_MEM.filter(x => (+x.windowClose === +S.close || +x.windowStart === +S.close) && Array.isArray(x.smoothedPath)).slice(-1)[0];
  const path = rawPath ? aiSmoothPath(rawPath, prevSameWindow ? prevSameWindow.smoothedPath : null) : null;
  AI.last = {
    call,
    confidence: clamp(parseInt(parsed.confidence, 10) || 50, 0, 100),
    reason: String(parsed.reason || "").slice(0, 180),
    path: path || null,
    at: nowS(),
    close: S.close
  };
  try { aiMemRecord(call, AI.last.confidence, AI.last.reason, rawPath, path); } catch (e) {}
  AI.lastWindow = S.close;
  AI.err = "";
  // Rebuild next-window forecast so the blend takes effect immediately when enabled.
  if (ST.aiBlendPath !== false && PROF.aiOn && (path || call === "UP" || call === "DOWN")) {
    try {
      PRED_HIST = PRED_HIST.filter((f) => !(f.for === S.close && !f.partial));
      PRED = null;
      try { localStorage.removeItem(PRED_KEY); } catch (_) {}
      refreshWindowPrediction();
    } catch (_) {}
  }
  if (manual) {
    const pathNote = path ? " · path blended" : (ST.aiBlendPath !== false ? " · direction tilt" : "");
    toast("AI call: " + call + " (" + AI.last.confidence + "%)" + pathNote);
  }
}

// AI routing: manual Ask AI goes through the Worker proxy first (browser-direct calls
// to providers like Groq are CORS-blocked); direct is only a fallback when the Worker
// route is unavailable, or for localhost endpoints the Worker cannot reach.
function aiIsLocalEndpoint(endpoint) {
  try { const h = new URL(endpoint).hostname.toLowerCase(); return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".local"); }
  catch (_) { return false; }
}
// Classify a Worker /api/ai-call failure. "fallback" = Worker route unavailable, try direct.
// "provider" = the provider answered (or timed out) via the Worker; surface it, never retry direct.
// "invalid" = request/endpoint rejected before any provider call; surface it.
function aiWorkerErrorKind(status, body) {
  if (body && body.provider) return "provider";
  if (status === 200 && body && body.err) return "provider"; // old worker.js reported provider errors as 200 {err}
  if (status === 401 || status === 404 || status === 429) return "fallback";
  if (status >= 500) return "provider";
  if (status >= 400) return "invalid";
  return "fallback"; // network failure reaching the Worker
}
function aiWorkerFailNote(fail) {
  if (!fail) return "";
  if (fail.status === 401) return "Worker token missing or wrong — set the recorder access token in Settings to match your Worker TOKEN secret.";
  if (fail.status === 404) return "Worker AI proxy not found — you're on GitHub Pages or an old worker.js; deploy the latest worker.js to Cloudflare.";
  if (fail.status === 429) return "Cloudflare Worker daily limit hit (resets 7 PM EST), so the AI proxy is unavailable right now.";
  return "Couldn't reach the Worker AI proxy.";
}
function aiDirectFailMessage(fail, directMsg) {
  const cors = /Failed to fetch|NetworkError|CORS|Load failed/i.test(directMsg || "");
  const note = aiWorkerFailNote(fail);
  if (cors) return (note ? note + " " : "") + "The browser also blocked the direct call to the AI provider (CORS) — the Worker proxy is the fix, so use the workers.dev site with the latest worker.js deployed.";
  return (note ? note + " " : "") + "Direct call failed: " + window.__lpErrMsg(new Error(directMsg || "request failed"));
}

async function callAIDirect(m, now) {
  const headers = {"Content-Type": "application/json"};
  if (PROF.aiApiKey) headers["Authorization"] = "Bearer " + PROF.aiApiKey;
  const res = await fetch(PROF.aiEndpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: PROF.aiModel || "gpt-4o-mini",
      temperature: 0.2,
      messages: [
        {role: "system", content: "You analyze short-term BTC binary prediction markets. Respond strictly in JSON with keys call, confidence, reason, and optional path (15 cumulative % moves)."},
        {role: "user", content: buildAiPrompt(m, now)}
      ]
    })
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 160);
    throw new Error("AI provider: " + window.__lpErr(res.status) + (detail ? " — " + detail : ""));
  }
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  const match = raw.match(/\{[\s\S]*\}/);
  const parsed = match ? JSON.parse(match[0]) : null;
  if (!parsed) throw new Error("Model did not return JSON");
  return parsed;
}
async function askAI(manual) {
  const now = nowS(), m = model(now);
  if (!PROF.aiEndpoint || (!PROF.aiOn && !manual)) { if (manual) toast("Configure and enable the AI Prediction API first"); return; }
  if (!m) { if (manual) toast("Waiting for live BTC price…"); return; }
  if (AI.busy) return;
  try {
    const u = new URL(PROF.aiEndpoint);
    const localHost = ["localhost", "127.0.0.1"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && localHost)) throw new Error("Use HTTPS (or localhost HTTP)");
  } catch (e) { AI.err = e.message || "Invalid URL"; renderAI(); if (manual) toast(AI.err); return; }
  AI.busy = true; AI.err = ""; renderAI();
  try {
    const local = aiIsLocalEndpoint(PROF.aiEndpoint);
    const native = !!(window.__lpNative && window.__lpNative.native);
    if (native && !local) {
      // App: direct native HTTP first (no CORS, no Worker quota), Worker
      // proxy as fallback. Either route failing must try the other.
      let directErr = null;
      try {
        const parsed = await callAIDirect(m, now);
        applyAiResultToForecast(parsed, manual);
        return;
      } catch (e) { directErr = e; logErr("ai-direct", e); }
      const w = await callAIViaWorker(m, now);
      if (w && w.call) { applyAiResultToForecast(w, manual); return; }
      if (w && (w.kind === "provider" || w.kind === "invalid")) throw new Error(w.err || "AI provider error");
      throw new Error(aiDirectFailMessage(w || {status: 0, kind: "fallback"}, directErr && directErr.message ? directErr.message : ""));
    }
    // Web: Worker proxy first (browser-direct is CORS-blocked for most
    // providers); direct only as fallback, or for localhost endpoints.
    let workerFail = null;
    if (!local) {
      const w = await callAIViaWorker(m, now);
      if (w && w.call) { applyAiResultToForecast(w, manual); return; }
      if (w && (w.kind === "provider" || w.kind === "invalid")) throw new Error(w.err || "AI provider error");
      workerFail = w || {status: 0, kind: "fallback"};
    }
    try {
      const parsed = await callAIDirect(m, now);
      applyAiResultToForecast(parsed, manual);
    } catch (e) {
      throw new Error(aiDirectFailMessage(workerFail, e && e.message ? e.message : ""));
    }
  } catch (e) {
    AI.err = window.__lpErrMsg(e);
    if (manual) toast("AI API error: " + AI.err);
  } finally {
    AI.busy = false; renderAI();
  }
}
// Client helper: POST to the Worker's /api/ai-call (manual Ask AI and auto-poll both use this).
// Success returns the parsed call; failure returns {err, status, kind} — see aiWorkerErrorKind.
async function callAIViaWorker(m, now) {
  const endpoint = PROF.aiEndpoint || "";
  if (!endpoint) return null;
  const model = PROF.aiModel || "gpt-4o-mini";
  const apiKey = PROF.aiApiKey || "";
  const snap = buildAiPrompt(m, now);
  const token = (localStorage.getItem("btc15_rec_token") || "").trim();
  let res;
  try {
    res = await fetch("/api/ai-call", {
      method: "POST",
      headers: {"Content-Type": "application/json", "Authorization": "Bearer " + token},
      body: JSON.stringify({
        endpoint,
        model,
        apiKey,
        messages: [
          {role: "system", content: "You analyze short-term BTC binary prediction markets. Respond strictly in JSON with keys: call (UP/DOWN/WAIT), confidence (0-100 integer), reason (max 25 words), and optional path (array of 15 cumulative percent moves from live price to each 1-minute close)."},
          {role: "user", content: snap}
        ]
      })
    });
  } catch (e) {
    return {err: "Couldn't reach the Worker AI proxy", status: 0, kind: "fallback"};
  }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok || (data && data.err)) {
    const kind = aiWorkerErrorKind(res.status, data);
    const detail = data && data.err ? String(data.err).slice(0, 220) : "";
    const err = kind === "provider" ? (detail || window.__lpErr(res.status, "AI provider"))
      : kind === "invalid" ? (detail || window.__lpErr(res.status, "AI request"))
      : aiWorkerFailNote({status: res.status});
    return {err, status: res.status, kind};
  }
  if (!data) return {err: "Worker AI proxy sent a non-JSON reply — old worker.js? Deploy the latest worker.js.", status: res.status, kind: "fallback"};
  // Normalize path if the worker returned it under a different key or as strings.
  if (!data.path) {
    const p = parseAiPath(data);
    if (p) data.path = p;
  }
  return data;
}

// Push the AI config to the Worker so its cron can poll while the tab is closed.
async function syncAiConfigToWorker() {
  const token = (localStorage.getItem("btc15_rec_token") || "").trim();
  if (!token || !PROF.aiEndpoint) return;
  try {
    await fetch("/api/ai-config", {
      method: "POST",
      headers: {"Content-Type": "application/json", "Authorization": "Bearer " + token},
      body: JSON.stringify({endpoint: PROF.aiEndpoint, model: PROF.aiModel, apiKey: PROF.aiApiKey, on: !!PROF.aiOn})
    });
  } catch (_) {}
}

if ($("#aiAskBtn")) $("#aiAskBtn").onclick = () => askAI(true);
if ($("#pgTestAiBtn")) $("#pgTestAiBtn").onclick = () => askAI(true);
if ($("#aiSaveBtn")) $("#aiSaveBtn").onclick = () => {
  const ep = ($("#aiEndpoint").value || "").trim();
  if (ep) {
    try {
      const u = new URL(ep);
      const localHost = ["localhost", "127.0.0.1"].includes(u.hostname);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && localHost)) throw new Error("HTTPS required");
    } catch (e) { return toast("Enter a valid HTTPS URL (or localhost HTTP)"); }
  }
  PROF.aiEndpoint = ep;
  PROF.aiModel = ($("#aiModel").value || "").trim() || "gpt-4o-mini";
  PROF.aiApiKey = ($("#aiApiKey").value || "").trim();
  PROF.aiOn = !!$("#aiOn").checked;
  PROF.aiAutoPoll = !!$("#aiAutoPoll").checked;
  ST.aiBlendPath = !!($("#aiBlendPath") && $("#aiBlendPath").checked); ST.aiBlendPathExplicit = true;
  saveProf();
  saveST();
  syncAiConfigToWorker();
  $("#modalAI").classList.remove("open");
  renderAI();
  // Rebuild forecast so the new blend preference takes effect on the next-window path.
  try {
    PRED_HIST = PRED_HIST.filter((f) => !(f.for === S.close && !f.partial));
    PRED = null;
    try { localStorage.removeItem(PRED_KEY); } catch (_) {}
    refreshWindowPrediction();
  } catch (_) {}
  toast("AI Prediction API saved · path blend " + (ST.aiBlendPath !== false ? "on" : "off"));
};
// Wire modalAuth buttons so there are no dead controls
if ($("#authSubmitBtn")) $("#authSubmitBtn").onclick = () => {
  const em = ($("#authEmail").value || "").trim();
  if (em) { PROF.name = em.slice(0,40) || PROF.name; saveProf(); renderAccount(); }
  $("#modalAuth").classList.remove("open");
  toast("Display name saved locally");
};
if ($("#authGoogleBtn")) $("#authGoogleBtn").onclick = () => {
  $("#modalAuth").classList.remove("open");
  toast("Continuing in local Solo Trader mode");
};
renderAI();

renderLists();
setView(curView);
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});
connect(); loadCandles(); loadKalshi();
setInterval(poll, 2000);
(function kalshiLoop(){ const left = S.close ? S.close - nowS() : 999; const wait = document.hidden ? 60000 : left < 120 ? 6000 : 20000; setTimeout(async () => { await loadKalshi(); kalshiLoop(); }, wait); })();
setInterval(() => { const now = nowS(); const candleAge = now - lastCandleFetch; if (!document.hidden && (candleAge > 60 || (S.candles.length < 60 && candleAge > 20))) loadCandles(); settleAll(now); roll(now); ui(now); }, 250);

// ---- Kalshi LIVE panel (real money; the worker holds the key and enforces the limits) ----
(function kalshiDemoUI() {
  const cb = $("#s_kdemo"), st = $("#s_kstat"), kb = $("#s_kkill"), lk = $("#s_klink"); if (lk) { lk.checked = !!ST.kLinkBal; lk.onchange = () => { ST.kLinkBal = lk.checked; saveST(); if (lk.checked) check(); }; } if (!cb) return;
  const tk = () => (localStorage.getItem("btc15_rec_token") || "").trim();
  const api = async (p, o = {}) => {
    const kn = await knRefresh();
    if (kn && kn.configured && (p === "status" || p === "kill")) {
      if (p === "kill") { const b = JSON.parse(o.body || "{}"); return window.__lpKalshi.setKill(b.on !== false); }
      return window.__lpKalshi.status();
    }
    return fetch("/api/klive/" + p, Object.assign({headers: {Authorization: "Bearer " + tk(), "Content-Type": "application/json"}}, o)).then(async (r) => { const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {} if (!r.ok) throw new Error(j.error || (r.status === 401 ? "Unauthorized — access token missing/wrong. Set it in Settings → Recorder to match your Worker TOKEN secret." : window.__lpErr(r.status, "Kalshi API"))); return j; }); };
  let killed = false;
  const rt = $("#realToggle");
  const paint = () => { if (!rt) return; const on = !!ST.kDemo; rt.textContent = on ? (killed ? "REAL · STOPPED" : "REAL MONEY") : "PAPER"; rt.style.color = on ? "#ff5a5f" : ""; rt.setAttribute("aria-pressed", on); cb.checked = on; if (warn) warn.hidden = !on; };
  const warn = (function () { if (!rt || !rt.parentElement) return null; const old = rt.parentElement.querySelector(".k-demo-warning"); if (old) return old; const w = document.createElement("div"); w.className = "k-demo-warning"; w.textContent = "WARNING: KALSHI LIVE — REAL money mode. All paper bets will place real Kalshi orders. Caps and kill switch apply."; rt.parentElement.insertBefore(w, rt); return w; })();
  if (warn) warn.hidden = !ST.kDemo;
  if (rt) rt.onclick = async () => {
    const on = !ST.kDemo;
    try {
      if (on) {
        const x = await api("status");
        if (!x.keyConfigured || x.authError) return toast(x.authError || "No Kalshi key configured");
        if (!confirm("Turn on REAL MONEY mode? New bets will place real Kalshi orders and the kill switch will be turned off.")) return;
      }
      ST.kDemo = on; saveST(); paint();
      await api("kill", {method: "POST", body: JSON.stringify({on: !on})});
      killed = !on; paint(); toast(on ? "Real money mode ON" : "Paper mode");
    } catch (e) { toast(e.message); }
  };
  setInterval(paint, 1000); knRefresh().then(paintStatus); // no auto signed check; explicit tap only
  cb.checked = !!ST.kDemo; cb.onchange = () => { if (cb.checked && !confirm("Mirror paper bets to Kalshi LIVE only? This uses REAL money. Worker caps and kill switch still apply.")) { cb.checked = false; return; } ST.kDemo = cb.checked; saveST(); toast(ST.kDemo ? "Kalshi LIVE mirror on" : "Kalshi LIVE mirror off"); };
  let checkBusy = false, checkAt = 0;
  function paintStatus() {
    let last = null; try { last = JSON.parse(localStorage.getItem("lp_klive_check") || "null"); } catch (e) {}
    const quota = window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil;
    const stale = last && Date.now() - last.at > 86400000;
    const routeTxt = KN && KN.configured ? "direct (device)" : "via Worker";
    const rs = $("#kRouteStat"); if (rs) rs.textContent = "Kalshi API route: " + routeTxt +
      (KN && KN.configured ? " · key " + (KN.keyIdHint || "on device") + " in secure storage" : " · no device key imported");
    st.textContent = "Route " + routeTxt + " · Mirror " + (ST.kDemo ? "ON (REAL)" : "OFF") +
      " · kill switch " + (last && last.killed != null ? (last.killed ? "ON" : "off") : "unknown until checked") +
      " · balance link " + (ST.kLinkBal ? "on" : "off") +
      (last && last.balance != null ? " · last balance $" + (last.balance / 100).toFixed(2) : " · no balance verified yet") +
      (last ? " · checked " + new Date(last.at).toLocaleString() + (stale ? " (stale >24h)" : "") : " · never checked") +
      (last && last.authError ? " · " + last.authError : "") +
      (quota ? " · Worker quota-held (local/paper unaffected)" : "") +
      " · Tap Check connection to verify keys — mirror stays OFF until balance shows.";
  }
  async function check(force) { if (checkBusy || (!force && Date.now() - checkAt < 10000)) return; checkBusy = true; checkAt = Date.now(); try { const x = await api("status"); killed = x.killed;
    try { localStorage.setItem("lp_klive_check", JSON.stringify({at: Date.now(), balance: x.balance != null ? x.balance : null, keyConfigured: !!x.keyConfigured, killed: !!x.killed, authError: x.authError || null, ordersToday: x.ordersToday, spentToday: x.spentToday})); } catch (e) {} if (x.authError && ST.kDemo) { ST.kDemo = false; cb.checked = false; const km = $("#kMirror"); if (km) km.checked = false; saveST(); paint(); } st.textContent = "LIVE · " + (x.keyConfigured ? "key found" : "no key configured") + " · " + (x.killed ? "KILL SWITCH ON" : "orders allowed")+(x.authError?" · "+x.authError:"") + (x.balance != null ? " · balance $" + (x.balance / 100).toFixed(2) : "") + " · today " + x.ordersToday + " orders, $" + x.spentToday.toFixed(2); kb.textContent = x.killed ? "Turn kill switch off" : "Kill switch: stop all orders";
    if (ST.kLinkBal && x.balance != null) { const open = A.pos.filter((q) => q.status === "open").length;
      if (!open) { A.balance = x.balance / 100; save(); dirty = true; st.textContent += " · paper balance linked: " + fmt$(A.balance); }
      else st.textContent += " · paper link skipped: " + open + " open paper position(s)"; } } catch (e) { st.textContent = e.message; } finally { checkBusy = false; } }
  $("#s_kcheck").onclick = () => check(true); const kbtn=document.querySelector("[data-modal=modalKalshi]"); if(kbtn)kbtn.addEventListener("click",()=>{const kp=$("#kPriv"); if(kp)kp.placeholder="Private key PEM — blank after save is normal; leave blank to keep saved key"; paintStatus();});
  kb.onclick = async () => { try { await api("kill", {method: "POST", body: JSON.stringify({on: !killed})}); check(); } catch (e) { st.textContent = e.message; } };
  const importToDevice=async(stat)=>{
    const x=await window.__lpKalshi.importKey($("#kKeyId").value.trim(), $("#kPriv").value.trim(),
      {maxCount:+$("#kMaxCount").value, maxMarket:+$("#kMaxMarket").value, maxDay:+$("#kMaxDay").value});
    ST.kDemo=false; cb.checked=false; $("#kMirror").checked=false; saveST();
    $("#kPriv").value=""; await knRefresh(); paintStatus();
    stat.textContent="Saved to secure device storage · key "+(x.keyIdHint||"")+" · caps "+x.maxCount+"/"+x.maxMarket+"/$"+x.maxDay+" · safety reset: mirror OFF, kill switch ON — tap Check connection, verify balance shows, then arm REAL deliberately";
  };
  const km=$("#kMoveBtn"); if(km) km.onclick=async()=>{const stat=$("#kCfgStat");try{
    if(!window.__lpKalshi||!window.__lpKalshi.available()){stat.textContent="Secure device storage is Android-app only. On web, Save sends the key to your Worker.";return;}
    if(!$("#kKeyId").value.trim()||!$("#kPriv").value.trim()){stat.textContent="Paste Key ID + private key above first, then Move. Nothing moves silently.";return;}
    await importToDevice(stat);
    stat.textContent+=" · JS copy wiped. Clear the Worker copy separately if you saved one there.";
  }catch(e){stat.textContent=e.message;}};
  const ks=$("#kSaveBtn"); if(ks) ks.onclick=async()=>{const stat=$("#kCfgStat");try{
    if(window.__lpKalshi&&window.__lpKalshi.available()&&$("#kPriv").value.trim()){
      if($("#kMirror").checked && !confirm("Enable Kalshi LIVE mirror? Paper bets will also place REAL-money orders, subject to caps and kill switch."))return;
      await importToDevice(stat); return;
    }
    if($("#kMirror").checked && !confirm("Enable Kalshi LIVE mirror? Paper bets will also place REAL-money orders, subject to caps and kill switch."))return;
    const body={keyId:$("#kKeyId").value.trim(),privateKey:$("#kPriv").value.trim(),maxCount:+$("#kMaxCount").value,maxMarket:+$("#kMaxMarket").value,maxDay:+$("#kMaxDay").value};
    const x=await api("config",{method:"POST",body:JSON.stringify(body)});
    ST.kDemo=false; cb.checked=false; $("#kMirror").checked=false; saveST();
    $("#kPriv").value=""; stat.textContent="Saved · key "+(x.keyConfigured?"configured":"not set (use Worker secrets)")+" · caps "+x.maxCount+"/"+x.maxMarket+"/$"+x.maxDay+" · safety reset: mirror OFF, kill switch ON — verify balance shows, then use REAL toggle deliberately"; check();
  }catch(e){stat.textContent=e.message;}};
  const kc=$("#kClearBtn"); if(kc) kc.onclick=async()=>{try{
    const kn=await knRefresh();
    if(kn&&kn.configured){await window.__lpKalshi.deleteKey(); await knRefresh(); paintStatus();
      $("#kKeyId").value="";$("#kPriv").value="";
      $("#kCfgStat").textContent="Device key deleted from secure storage · mirror OFF, kill switch ON. Worker copy, if any, unchanged.";return;}
    await api("config",{method:"DELETE"});$("#kKeyId").value="";$("#kPriv").value="";$("#kCfgStat").textContent="Saved key cleared from Worker/D1. Worker secrets, if set, still apply.";check();}catch(e){$("#kCfgStat").textContent=e.message;}};
})();
requestAnimationFrame(draw);
})();
