/* Livepred native bridge, v2.4.
   Loaded BEFORE app.js (script tag in BOTH web + Android index.html; the
   web copy no-ops/hides on known web hosts so tree syncs cannot drop it).
   v1.5 bug (root cause): index.html had NO native-bridge.js script tag at
   all -- a web->Android tree sync overwrote it, so this file shipped in
   the APK but never ran: no toggle, no direct quotes, no windows file.
   v1.6: the diagnostic box renders in any plausible app context even if
   detection fails, init steps are isolated, and the APK build asserts
   the script tag exists before app.js.
   v1.1 bug: native detection ran exactly once at script load. If Capacitor's
   injected JS had not landed yet (or isNativePlatform() was not ready), the
   bridge silently returned forever: no screen-off toggle, no direct quotes.
   v1.2: a pass-through fetch wrapper is installed immediately (so app.js
   captures it and late detection still routes correctly), detection retries
   for ~10s accepting several signals, the toggle re-inserts itself if the
   settings DOM is re-rendered, diagnostics are shown instead of silence, and
   saved windows are persisted to an app-private file on the device (atomic
   write + backup in the native plugin), restored/merged on start and
   autosaved on change — not only in WebView IndexedDB.
   On the real web this stays a no-op: the wrapper passes every call through
   untouched and no UI is added.
   In the Capacitor app:
   - Public Kalshi quote GETs (/api/kalshi/*, allowlisted paths only) go
     DIRECT to Kalshi via CapacitorHttp (no CORS), falling back to the
     Cloudflare Worker route on failure. Signed/live routes never direct.
   - Other /api/* calls (sync, AI fallback, signed live orders) are
     rewritten to the deployed Worker origin, since relative /api does
     not exist inside the app.
   - AI Ask tries the configured provider directly first (app.js hook),
     then the Worker proxy.
   - Recorder foreground-service toggle + tick merge on resume. */
(function () {
  "use strict";
  var VERSION = "6.3.0";
  var BOOT_AT = Date.now();
  var WORKER_BASE = "https://livepred.gokublueslayerio.workers.dev";
  var KALSHI_BASE = "https://external-api.kalshi.com/trade-api/v2";
  var state = {
    native: false, route: "web", lastErr: "", recorder: null, lastMerge: null,
    version: VERSION, detectedVia: "", pluginReady: false, recorderOn: null,
    windowsSaved: null, windowsSavedAt: null, windowsRestored: null,
    recorderResponds: false, initErrors: [], detectionExpired: false
  };
  window.__lpNative = state;

  // v83: settings/trades presence captured NOW, before app.js loads and
  // its migrations save defaults back (that would make a fresh/data-loss
  // profile look like settings survived). Drives the restore banner:
  // settings still present at boot = not a data-loss restore, no banner.
  var bootSettingsPresent = false;
  try {
    bootSettingsPresent = ["btc15_settings_v1", "btc15_wallets_v1",
      "btc15_paper_v1"].some(function (k) {
        var v = localStorage.getItem(k);
        return !!(v && v.length > 2);
      });
  } catch (e) {}
  state.settingsPresentAtBoot = bootSettingsPresent;

  function later(fn, ms) {
    var t = setTimeout(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  }
  function every(fn, ms) {
    var t = setInterval(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  }

  // ---- Native detection (multiple signals, retried) ----
  function detect() {
    var cap = null;
    try { cap = window.Capacitor || null; } catch (e) {}
    if (cap) {
      try {
        if (typeof cap.isNativePlatform === "function" && cap.isNativePlatform()) return "isNativePlatform";
      } catch (e) {}
      try {
        var p = typeof cap.getPlatform === "function" ? cap.getPlatform() : "";
        if (p === "android" || p === "ios") return "getPlatform:" + p;
      } catch (e) {}
      try {
        if (cap.Plugins && cap.Plugins.LivepredRecorder) return "recorder-plugin";
      } catch (e) {}
    }
    try {
      var loc = window.location || {};
      if (loc.protocol === "capacitor:") return "capacitor-origin";
      // Capacitor Android serves the app from https://localhost (androidScheme
      // https, default hostname localhost). This fires even if Capacitor's JS
      // injection failed entirely, so the toggle + diagnostics still appear.
      if (loc.protocol === "https:" && loc.hostname === "localhost") return "localhost-origin";
    } catch (e) {}
    try {
      if (cap && cap.Plugins && (cap.Plugins.App || cap.Plugins.SplashScreen || cap.Plugins.CapacitorHttp)) {
        return "capacitor-plugins";
      }
    } catch (e) {}
    return "";
  }
  state.detect = detect;

  function originHost() {
    try { return (window.location && window.location.hostname) || ""; } catch (e) { return ""; }
  }
  function originText() {
    try {
      var l = window.location || {};
      return (l.protocol || "?") + "//" + (l.hostname || "?") + (l.port ? ":" + l.port : "");
    } catch (e) { return "unknown"; }
  }
  // Hosts that are definitely the plain web build: never show the native
  // box there (unless Capacitor signals prove it is really the app).
  function knownWebHost() {
    var h = originHost();
    if (/\.workers\.dev$/i.test(h) || /\.github\.io$/i.test(h)) return true;
    // localhost WITH a dev port (vite/python http.server) is web dev;
    // bare https://localhost (no port) is Capacitor Android.
    try {
      var l = window.location || {};
      if ((h === "localhost" || h === "127.0.0.1") && l.port) return true;
    } catch (e) {}
    return false;
  }
  // Contexts where this might be the Android app: render the diagnostic
  // box even if every Capacitor signal fails, so failure is visible in a
  // screenshot instead of silently absent (the v1.1-v1.5 bug).
  function plausibleAppContext() {
    try { if (window.Capacitor) return true; } catch (e) {}
    try {
      var l = window.location || {};
      if (l.protocol === "capacitor:" || l.protocol === "file:") return true;
      if (l.hostname === "localhost" && !l.port) return true;
    } catch (e) {}
    try {
      var ua = (window.navigator && window.navigator.userAgent) || "";
      if (/;\s*wv\)/i.test(ua)) return true; // Android WebView marker
      if (/Android/i.test(ua) && /Version\//i.test(ua)) return true;
    } catch (e) {}
    return false;
  }
  function shouldShowBox() {
    if (state.native) return true;
    if (knownWebHost()) return false;
    // Plausible app context, or an unknown host we cannot prove is web:
    // show diagnostics. Known web hosts above are the only silent case.
    return true;
  }
  state.knownWebHost = knownWebHost;
  state.plausibleAppContext = plausibleAppContext;
  state.shouldShowBox = shouldShowBox;
  state.originText = originText;

  function plugin(name) {
    try {
      var cap = window.Capacitor;
      return (cap && cap.Plugins && cap.Plugins[name]) || null;
    } catch (e) { return null; }
  }
  state.plugin = plugin;

  // v1.3 bug: Capacitor's own bridge JS (assets/native-bridge.js in the APK,
  // which defines Capacitor.nativePromise) was missing from the manual build,
  // so every plugin proxy threw "w.Capacitor.nativePromise is not a function"
  // SYNCHRONOUSLY — and the sync throw killed the Worker fallback too.
  // v1.4 ships that asset (build script asserts it) AND every plugin call
  // here is wrapped so a sync throw becomes a rejection callers can catch.
  function bridgeOk() {
    try {
      var cap = window.Capacitor;
      return !!(cap && typeof cap.nativePromise === "function");
    } catch (e) { return false; }
  }
  state.bridgeOk = bridgeOk;
  function callPlugin(obj, method, args) {
    try {
      if (!obj || typeof obj[method] !== "function") {
        return Promise.reject(new Error("plugin method unavailable: " + method));
      }
      return Promise.resolve(obj[method](args));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  state.callPlugin = callPlugin;
  function plainErr(e) {
    var m = (e && e.message) || String(e || "");
    if (/nativePromise|Capacitor|is not a function/i.test(m)) return "app connection hiccup — update the app if it persists";
    return m || "unknown error";
  }
  state.plainErr = plainErr;
  // v1.9: pending = ticks AFTER merged-through only. Native count can lie
  // if an older build never persisted mergedThrough (Capacitor getLong
  // dropped JS numbers); JS knows what it merged, so reconcile here.
  function pendingTicksOf(rec) {
    if (!rec) return 0;
    var through = Math.max(+rec.mergedThrough || 0,
      (state.lastMerge && +state.lastMerge.through) || 0);
    try { through = Math.max(through, +localStorage.getItem("lp_merged_through") || 0); } catch (e) {}
    var lastAt = +rec.lastAt || 0;
    if (through > 0 && lastAt > 0 && through >= lastAt) return 0;
    var native = rec.pendingTicks != null ? +rec.pendingTicks : null;
    if (through > 0 && lastAt > through) {
      var est = Math.ceil((lastAt - through) / 20) + 1;
      return native != null ? Math.min(native, est) : est;
    }
    return native != null ? native : 0;
  }
  state.pendingTicksOf = pendingTicksOf;

  // Same allowlist as the Worker/proxy: only public KXBTC15M market reads.
  function kalshiDirectUrl(apiUrl) {
    var rest = String(apiUrl).slice("/api/kalshi".length);
    var q = rest.indexOf("?");
    var path = q >= 0 ? rest.slice(0, q) : rest;
    var params = new URLSearchParams(q >= 0 ? rest.slice(q + 1) : "");
    var intP = function (k) { var v = params.get(k);
      return v != null && /^\d{1,12}$/.test(v) ? v : null; };
    var cursor = params.get("cursor");
    if (cursor != null && !/^[A-Za-z0-9._-]{1,200}$/.test(cursor)) return null;
    var page = function (maxLimit) {
      var limit = Math.max(1, Math.min(maxLimit,
        parseInt(params.get("limit") || "2", 10) || 2));
      var out = "&limit=" + limit;
      if (cursor) out += "&cursor=" + encodeURIComponent(cursor);
      ["min_close_ts", "max_close_ts", "min_ts", "max_ts"].forEach(function (k) {
        var v = intP(k); if (v) out += "&" + k + "=" + v;
      });
      return out;
    };
    if (path === "/historical/cutoff") return KALSHI_BASE + "/historical/cutoff";
    if (path === "/exchange/status" || path === "/exchange/schedule")
      return KALSHI_BASE + path; // v84 maintenance diagnosis (read-only)
    if (path === "/markets" || path === "/historical/markets") {
      var series = params.get("series_ticker") || "KXBTC15M";
      if (series !== "KXBTC15M") return null;
      if (path === "/historical/markets")
        return KALSHI_BASE + "/historical/markets?series_ticker=KXBTC15M" + page(1000);
      var status = params.get("status") || "open";
      if (["open", "closed", "settled"].indexOf(status) < 0) return null;
      return KALSHI_BASE + "/markets?series_ticker=KXBTC15M&status=" + status +
        page(status === "settled" ? 1000 : 10);
    }
    var m = path.match(/^\/markets\/(KXBTC15M-[A-Za-z0-9-]+)$/);
    if (m) return KALSHI_BASE + "/markets/" + encodeURIComponent(m[1]);
    m = path.match(/^\/(?:series\/KXBTC15M\/markets|historical\/markets)\/(KXBTC15M-[A-Za-z0-9-]+)\/candlesticks$/);
    if (m) {
      var st = intP("start_ts"), en = intP("end_ts");
      var per = params.get("period_interval") || "1";
      if (!st || !en || ["1", "60", "1440"].indexOf(per) < 0) return null;
      return KALSHI_BASE + path + "?start_ts=" + st + "&end_ts=" + en +
        "&period_interval=" + per;
    }
    if (path === "/markets/trades" || path === "/historical/trades") {
      var tk = params.get("ticker") || "";
      if (!/^KXBTC15M-[A-Za-z0-9-]+$/.test(tk)) return null;
      return KALSHI_BASE + path + "?ticker=" + encodeURIComponent(tk) + page(1000);
    }
    return null;
  }
  state.kalshiDirectUrl = kalshiDirectUrl; // exposed for tests
  state.workerBase = WORKER_BASE;

  // ---- Transport ----
  var realFetch = window.fetch.bind(window);

  function headersToObject(h) {
    var out = {};
    if (!h) return out;
    try {
      if (typeof h.forEach === "function") { h.forEach(function (v, k) { out[k] = v; }); return out; }
    } catch (e) {}
    if (Array.isArray(h)) { h.forEach(function (pair) { if (pair && pair[0]) out[pair[0]] = pair[1]; }); return out; }
    Object.keys(h).forEach(function (k) { out[k] = h[k]; });
    return out;
  }

  // Native HTTP via CapacitorHttp plugin (bypasses WebView CORS even when the
  // fetch patch was captured before Capacitor injected its own). Returns a
  // fetch Response, or null when the plugin is unavailable.
  function nativeHttp(url, opts) {
    var http = plugin("CapacitorHttp");
    if (!http || typeof http.request !== "function" || !bridgeOk()) return Promise.resolve(null);
    opts = opts || {};
    var data = opts.body;
    if (typeof data === "string" && data) {
      try { data = JSON.parse(data); } catch (e) { /* keep raw string */ }
    }
    return callPlugin(http, "request", {
      url: url,
      method: (opts.method || "GET").toUpperCase(),
      headers: headersToObject(opts.headers),
      data: data == null ? undefined : data,
      connectTimeout: 15000,
      readTimeout: 20000
    }).then(function (res) {
      var body = res && res.data != null ? res.data : "";
      if (typeof body !== "string") body = JSON.stringify(body);
      var status = (res && res.status) || 200;
      var init = { status: status, headers: (res && res.headers) || {} };
      if (status === 204 || status === 304) return new Response(null, init);
      return new Response(body, init);
    });
  }

  function transport(url, opts, plainFallback) {
    // Native HTTP first when available; plain fetch as fallback. A sync
    // throw from either layer must still reach the fallback (v1.3 bug).
    var first;
    try { first = nativeHttp(url, opts); }
    catch (e) { first = Promise.resolve(null); }
    return Promise.resolve(first).then(function (r) {
      if (r) return r;
      if (plainFallback === false) throw new Error("native HTTP unavailable");
      return realFetch(url, opts);
    }, function (e) {
      if (plainFallback === false) throw e;
      return realFetch(url, opts);
    });
  }
  state.transport = transport;

  // Installed immediately, before app.js captures fetch. Until native is
  // detected this is a pure pass-through, so web behavior is unchanged; once
  // detected (even seconds later) subsequent polls route direct.
  window.fetch = async function (input, opts) {
    if (!state.native) return realFetch(input, opts);
    var url = String((input && input.url) || input);
    var method = ((opts && opts.method) || (input && input.method) || "GET").toUpperCase();
    if (url.indexOf("/api/kalshi/") === 0 && method === "GET") {
      var direct = bridgeOk() ? kalshiDirectUrl(url) : null; // no native HTTP -> Worker, plain fetch would CORS-fail
      if (direct) {
        try {
          var r = await transport(direct, { method: "GET", headers: { "Accept": "application/json" } }, false);
          var noFallback = url.indexOf("/historical/") >= 0 ||
            url.indexOf("/candlesticks") >= 0 || url.indexOf("/trades") >= 0;
          if (!noFallback && (r.status === 404 || r.status === 429 || r.status >= 500)) throw new Error("Kalshi direct HTTP " + r.status);
          if (state.route !== "direct") { state.route = "direct"; updateStatusLine(); }
          state.lastErr = "";
          return r;
        } catch (e) {
          state.route = "fallback"; state.lastErr = (e && e.message) || "direct unreachable";
          updateStatusLine();
          // fall through to the Worker route for this same request
        }
      }
    }
    if (url.indexOf("/api/") === 0) {
      if (url.indexOf("/api/klive/kill") !== 0 && window.__lpQuotaUntil &&
          Date.now() < window.__lpQuotaUntil) {
        return new Response(JSON.stringify({error: "Cloudflare limit — running local-only, retrying later"}),
          {status: 429, headers: {"Content-Type": "application/json"}});
      }
      // Count only this actual Worker send (direct Kalshi quotes above
      // never reach here) — v66 counter accuracy.
      try { if (window.__lpCountWorkerRequest) window.__lpCountWorkerRequest(url); } catch (e) {}
      // No relative /api inside the app: send to the deployed Worker.
      // Signed/live routes only ever take this path, never direct, and are
      // never auto-retried (a retry could double-place an order).
      try {
        return await transport(WORKER_BASE + url, opts);
      } catch (e) {
        if (method === "GET") return realFetch(WORKER_BASE + url, opts);
        throw e;
      }
    }
    if (/^https:\/\/api\.exchange\.coinbase\.com\//i.test(url) && method === "GET") {
      // v75: Coinbase REST via native HTTP first — WebView fetch from
      // https://localhost can fail while native recorder polls fine.
      return transport(url, opts);
    }
    if (/^https:\/\//i.test(url) && method !== "GET" &&
        url.indexOf(WORKER_BASE) !== 0 && url.indexOf("api.exchange.coinbase.com") < 0) {
      // AI provider / webhook POSTs: native HTTP avoids WebView CORS.
      return transport(url, opts);
    }
    return realFetch(input, opts);
  };

  // ---- Saved windows: durable on-device file (native plugin storage) ----
  var windowsSaveTimer = null, windowsSaving = false, windowsDirty = false;
  var windowsRestored = false, windowsRestoreTries = 0;
  var windowsExplicitClear = false;

  function windowsStatusText() {
    var sync = state.windowsSync;
    if (sync && sync.at) {
      var t = new Date(sync.at);
      var hhmm = ("0" + t.getHours()).slice(-2) + ":" + ("0" + t.getMinutes()).slice(-2);
      return "Windows sync: " + sync.total + " windows · last synced " + hhmm +
        " · device file " + sync.device + " · app " + sync.app +
        (sync.pendingTicks ? " · pending merge " + sync.pendingTicks + " ticks" : " · all merged") +
        (sync.error ? " · error: " + sync.error : "");
    }
    if (state.windowsSaved == null) return "Windows sync: checking…";
    return "Windows sync: " + state.windowsSaved + " recorded windows on device file" + (state.windowsSavedTotal != null && state.windowsSavedTotal > state.windowsSaved ? " (" + state.windowsSavedTotal + " total incl. seed in app storage)" : "");
  }
  state.windowsStatusText = windowsStatusText;

  function updateWindowsLine() {
    try {
      var el = document.querySelector("#lpNativeWindowsStatus");
      if (el) el.textContent = windowsStatusText();
    } catch (e) {}
    updateStatusLine();
  }

  function saveWindowsNow(force) {
    var rec = plugin("LivepredRecorder");
    if (!state.native || !rec || typeof rec.saveWindows !== "function" ||
        typeof window.__lpWindowsSnapshot !== "function") return Promise.resolve(null);
    if (windowsSaving) { windowsDirty = true; return Promise.resolve(null); }
    var snap;
    try { snap = window.__lpWindowsSnapshot(); } catch (e) { return Promise.resolve(null); }
    if (!snap || !Array.isArray(snap.windows)) return Promise.resolve(null);
    // v73 data-loss guard: a fresh/empty profile must never overwrite
    // the device windows file before restore ran, and no save may shrink
    // the device file (merge never deletes; explicit clear is separate).
    if (!force && !windowsRestored && !windowsExplicitClear) {
      windowsDirty = true;
      state.windowsSaveBlocked = "waiting for device-file restore";
      return Promise.resolve(null);
    }
    var snapTotal = snap.count != null ? snap.count : snap.windows.length;
    if (!force && !windowsExplicitClear && state.windowsSavedTotal != null &&
        snapTotal < state.windowsSavedTotal) {
      state.windowsSaveBlocked = "refused shrink " + state.windowsSavedTotal +
        " -> " + snapTotal + " windows (device file kept)";
      updateWindowsLine();
      return Promise.resolve(null);
    }
    state.windowsSaveBlocked = "";
    windowsSaving = true;
    return callPlugin(rec, "saveWindows", { json: JSON.stringify(snap), force: !!force }).then(function (res) {
      state.windowsSaved = res && res.count != null ? res.count : snap.windows.length;
      state.windowsSavedTotal = snapTotal;
      state.windowsSavedAt = res && res.savedAt ? res.savedAt : Date.now();
      updateWindowsLine();
      return res;
    }).catch(function () { return null; }).then(function (res) {
      windowsSaving = false;
      if (windowsDirty) { windowsDirty = false; scheduleWindowsSave(500); }
      return res;
    });
  }
  state.saveWindowsNow = saveWindowsNow;

  function scheduleWindowsSave(delayMs) {
    if (!state.native) return;
    if (windowsSaveTimer) clearTimeout(windowsSaveTimer);
    windowsSaveTimer = later(function () {
      windowsSaveTimer = null;
      saveWindowsNow();
    }, delayMs == null ? 3000 : delayMs);
  }
  state.scheduleWindowsSave = scheduleWindowsSave;

  // app.js hooks: histSave() notifies on every saved-window change
  // (window close, merge, grading, backfill, import); memReset notifies clear.
  window.__lpNativeWindowsChanged = function () { scheduleWindowsSave(3000); };
  // One-shot explicit-delete save (seed history delete): bypasses the
  // shrink guard for this save only; guard stays armed afterwards.
  window.__lpNativeWindowsForceSave = function () { return saveWindowsNow(true); };
  window.__lpNativeWindowsCleared = function () {
    windowsExplicitClear = true;
    var rec = plugin("LivepredRecorder");
    state.windowsSaved = 0; state.windowsSavedAt = Date.now();
    updateWindowsLine();
    if (rec && typeof rec.clearWindows === "function") {
      callPlugin(rec, "clearWindows").catch(function () {});
    }
  };

  // v73: fresh profile (uninstall/clear-storage/install-over gone wrong)
  // must never silently start empty when a device file exists. After an
  // auto-restore that added windows, say what came back and what did not
  // (settings/trades/AI keys are NOT in the device file) + import prompt.
  // v83: banner showed on every leave/return (WebView reload -> boot
  // restore -> localBefore 0 before IDB loads -> prompt again; "Got it"
  // persisted nothing). Now: show once per genuine restore/data-loss.
  // Settings/trades present at boot (captured pre-app.js) = not data
  // loss, never show. Dismissal persists a fingerprint (added/total
  // count + app version); same fingerprint never re-shows, a different
  // count is a new genuine event. Resume/visibilitychange cannot
  // re-show: restore runs once per boot and an in-session fingerprint
  // guard covers re-entry.
  /* lp-restore-pure:start */
  function lpRestoreFingerprint(added, total, version) {
    return "restore:v" + version + ":added" + (added | 0) +
      ":total" + (total | 0);
  }
  function lpRestoreBannerDecision(o) {
    o = o || {};
    var fp = lpRestoreFingerprint(o.added, o.total, o.version);
    if (!(o.added > 0)) return {show: false, fingerprint: fp, reason: "no-added"};
    if (o.localBefore > 0)
      return {show: false, fingerprint: fp, reason: "local-present"};
    if (o.settingsPresent)
      return {show: false, fingerprint: fp, reason: "settings-present"};
    if (o.alreadyShown && o.alreadyShown === fp)
      return {show: false, fingerprint: fp, reason: "already-shown-session"};
    if (o.dismissed && o.dismissed.fingerprint === fp)
      return {show: false, fingerprint: fp, reason: "dismissed"};
    return {show: true, fingerprint: fp, reason: "genuine-restore"};
  }
  /* lp-restore-pure:end */
  var freshRestoreShownFp = null;
  function freshRestoreDismissed() {
    try {
      var d = JSON.parse(localStorage.getItem(
        "lp_fresh_restore_dismissed") || "null");
      if (d && d.fingerprint) return d;
      // Legacy (pre-v83): lp_fresh_restore was written on every prompt
      // with no dismissal. Seed a dismissal from it so upgrading users
      // who already saw the banner are not nagged again for that event.
      var legacy = JSON.parse(localStorage.getItem(
        "lp_fresh_restore") || "null");
      if (legacy && legacy.total != null) {
        return {fingerprint: lpRestoreFingerprint(legacy.added,
          legacy.total, VERSION), added: legacy.added,
          total: legacy.total, version: VERSION, legacy: true};
      }
    } catch (e) {}
    return null;
  }
  function freshRestorePrompt(added, total, aiCount, localBefore) {
    try {
      var decision = lpRestoreBannerDecision({added: added, total: total,
        version: VERSION, localBefore: localBefore || 0,
        settingsPresent: bootSettingsPresent,
        alreadyShown: freshRestoreShownFp,
        dismissed: freshRestoreDismissed()});
      state.freshRestoreDecision = decision;
      if (!decision.show) return false;
      freshRestoreShownFp = decision.fingerprint;
      var msg = "Restored " + added + " saved windows" +
        (aiCount ? " + " + aiCount + " AI memory calls" : "") +
        " from the on-device file (" + total + " total). Settings, " +
        "paper trades/wallets and API keys are not in that file — " +
        "import your settings/workspace backup (or a Downloads " +
        "livepred-saved-windows file) to get those back.";
      state.freshRestore = {added: added, total: total, ai: aiCount || 0,
        at: Date.now(), msg: msg};
      try { localStorage.setItem("lp_fresh_restore", JSON.stringify(state.freshRestore)); } catch (e) {}
      if (window.__lpToast) window.__lpToast(msg);
      if (document.body && !document.querySelector("#lpFreshRestore")) {
        var bar = el("div", null, "");
        bar.id = "lpFreshRestore";
        bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:76px;" +
          "z-index:9999;background:#132033;color:#e8f1ff;border:1px solid #2b4a73;" +
          "border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.45;" +
          "box-shadow:0 8px 30px rgba(0,0,0,.45)";
        var txt = el("div", null, msg);
        var row = el("div", null, "");
        row.style.cssText = "display:flex;gap:8px;margin-top:10px;flex-wrap:wrap";
        var dismiss = function () {
          try { localStorage.setItem("lp_fresh_restore_dismissed",
            JSON.stringify({fingerprint: decision.fingerprint,
              added: added, total: total, version: VERSION,
              at: Date.now()})); } catch (e) {}
          bar.remove();
        };
        var imp = el("button", "btn-sec", "Import backup file");
        imp.addEventListener("click", function () { dismiss();
          var f = document.querySelector("#lpUpdFile, #lpImportFile") ||
            document.querySelector('input[type="file"][accept*="json"]');
          if (f) f.click();
          else if (window.__lpToast)
            window.__lpToast("Settings > App updates & files > Import Livepred file");
        });
        var ok = el("button", "btn-sec", "Got it");
        ok.addEventListener("click", dismiss);
        row.appendChild(imp); row.appendChild(ok);
        bar.appendChild(txt); bar.appendChild(row);
        document.body.appendChild(bar);
      }
    } catch (e) {}
  }
  state.freshRestorePrompt = freshRestorePrompt;

  function restoreWindows() {
    if (windowsRestored) return Promise.resolve(null);
    var rec = plugin("LivepredRecorder");
    if (!rec || typeof rec.loadWindows !== "function" ||
        typeof window.__lpWindowsRestore !== "function") {
      // Plugin or app.js hook not ready yet: retry for ~30s.
      if (++windowsRestoreTries <= 15) later(restoreWindows, 2000);
      return Promise.resolve(null);
    }
    var localBefore = 0;
    try { localBefore = window.__lpWindowsSnapshot().windows.length; } catch (e) {}
    return callPlugin(rec, "loadWindows").then(function (res) {
      var rows = [], aiCount = 0;
      try {
        var parsed = res && res.json ? JSON.parse(res.json) : null;
        rows = Array.isArray(parsed) ? parsed : ((parsed && parsed.windows) || []);
        if (parsed && Array.isArray(parsed.aiMemory) && typeof window.__lpAiMemoryImport === "function") {
          aiCount = parsed.aiMemory.length;
          window.__lpAiMemoryImport(parsed.aiMemory);
        }
        if (parsed && Array.isArray(parsed.underdogCandidates) && typeof window.__lpUnderdogRestore === "function") {
          window.__lpUnderdogRestore(parsed.underdogCandidates);
          if (Array.isArray(parsed.settleCandidates) && typeof window.__lpSettleRestore === "function") window.__lpSettleRestore(parsed.settleCandidates);
          if (parsed.context && typeof window.__lpCtxRestore === "function") window.__lpCtxRestore(parsed.context);
          if (parsed.dna && typeof window.__lpDnaRestore === "function") window.__lpDnaRestore(parsed.dna);
        }
        if (parsed && parsed.learning && typeof window.__lpLearningImport === "function") {
          window.__lpLearningImport(parsed.learning);
        }
      } catch (e) { rows = []; }
      if (res && res.count != null) {
        state.windowsSaved = res.count;
        state.windowsSavedAt = res.savedAt || state.windowsSavedAt;
      }
      if (!rows.length) {
        // Device file claims windows but none parsed: do NOT seed/overwrite.
        if (res && res.count > 0) {
          state.windowsSaveBlocked = "device file has " + res.count +
            " windows but none parsed — file kept, not overwritten";
          if (++windowsRestoreTries <= 15) later(restoreWindows, 2000);
          updateWindowsLine();
          return null;
        }
        windowsRestored = true;
        updateWindowsLine();
        // Seed only when local actually has windows; never write empty.
        if (localBefore > 0) scheduleWindowsSave(1000);
        return null;
      }
      var out = window.__lpWindowsRestore(rows);
      if (!out) { // IndexedDB not ready yet in app.js: retry, lose nothing
        if (++windowsRestoreTries <= 15) later(restoreWindows, 2000);
        return null;
      }
      windowsRestored = true;
      state.windowsRestored = out;
      updateWindowsLine();
      if (out.added > 0 && localBefore === 0)
        freshRestorePrompt(out.added, localBefore + out.added, aiCount,
          localBefore);
      else if (out.added > 0 && !bootSettingsPresent && window.__lpToast)
        window.__lpToast("Restored " + out.added + " saved windows from device file");
      scheduleWindowsSave(1000); // persist the merged union back to device
      return out;
    }).catch(function () {
      if (++windowsRestoreTries <= 15) later(restoreWindows, 2000);
      return null;
    });
  }
  state.restoreWindows = restoreWindows;

  // Local window sync (on-device, no cloud): two-way merge between app
  // storage and the native device file. Merge by close, most-complete
  // wins (app.js rule), never deletes. Runs on launch/resume/5min/manual.
  var syncing = false;
  function syncWindowsNow(manual) {
    var rec = plugin("LivepredRecorder");
    if (!state.native || !rec || syncing ||
        typeof window.__lpWindowsSnapshot !== "function" ||
        typeof window.__lpWindowsRestore !== "function") return Promise.resolve(null);
    syncing = true;
    var deviceCount = null, mergeOut = null;
    return callPlugin(rec, "loadWindows").then(function (res) {
      deviceCount = res && res.count != null ? res.count : 0;
      var rows = [];
      try {
        var parsed = res && res.json ? JSON.parse(res.json) : null;
        rows = Array.isArray(parsed) ? parsed : ((parsed && parsed.windows) || []);
        if (parsed && Array.isArray(parsed.aiMemory) &&
            typeof window.__lpAiMemoryImport === "function")
          window.__lpAiMemoryImport(parsed.aiMemory);
        if (parsed && Array.isArray(parsed.underdogCandidates) &&
            typeof window.__lpUnderdogRestore === "function")
          window.__lpUnderdogRestore(parsed.underdogCandidates);
          if (Array.isArray(parsed.settleCandidates) && typeof window.__lpSettleRestore === "function") window.__lpSettleRestore(parsed.settleCandidates);
          if (parsed.context && typeof window.__lpCtxRestore === "function") window.__lpCtxRestore(parsed.context);
          if (parsed.dna && typeof window.__lpDnaRestore === "function") window.__lpDnaRestore(parsed.dna);
        if (parsed && parsed.learning &&
            typeof window.__lpLearningImport === "function")
          window.__lpLearningImport(parsed.learning);
        if (parsed && Array.isArray(parsed.watchdog) && parsed.watchdog.length) {
          var seenWd = {};
          wdLog.forEach(function (x) { seenWd[x.id + "|" + x.at] = 1; });
          parsed.watchdog.forEach(function (x) {
            if (x && x.id && !seenWd[x.id + "|" + x.at]) wdLog.push(x);
          });
          wdLog.sort(function (a, b) { return a.at - b.at; });
          wdLog = wdLog.slice(-200);
          try { localStorage.setItem(WD_KEY, JSON.stringify(wdLog)); } catch (e) {}
        }
      } catch (e) { rows = []; }
      if (rows.length) mergeOut = window.__lpWindowsRestore(rows);
      // v73: never save local snapshot over a device file we could not
      // merge (fresh empty profile / IndexedDB not ready / parse fail).
      if (deviceCount > 0 && (!rows.length || !mergeOut)) {
        state.windowsSaveBlocked = "sync kept device file (" + deviceCount +
          " windows) — merge not ready, local save skipped";
        windowsRestored = false;
        later(restoreWindows, 2000);
        throw new Error(state.windowsSaveBlocked);
      }
      if (!windowsRestored && rows.length) windowsRestored = true;
      return saveWindowsNow();
    }).then(function () {
      var snap = window.__lpWindowsSnapshot();
      var pending = pendingTicksOf(state.recorder);
      state.windowsSync = {at: Date.now(), total: snap.count != null ? snap.count : snap.windows.length,
        app: snap.count != null ? snap.count : snap.windows.length, device: state.windowsSaved != null ? state.windowsSaved : deviceCount,
        added: mergeOut ? mergeOut.added : 0, updated: mergeOut ? mergeOut.updated : 0,
        pendingTicks: pending, error: ""};
      windowsRestored = true;
      updateWindowsLine();
      if (manual) {
        var msg = "Windows synced: +" + state.windowsSync.added + " added, " +
          state.windowsSync.updated + " updated, " + state.windowsSync.total + " total";
        try { if (window.__lpToast) window.__lpToast(msg); } catch (e) {}
        var el = document.querySelector("#lpNativeWindowsStatus");
        if (el) el.textContent = msg + " · " + windowsStatusText();
      }
      maybeAutoBackup();
      return state.windowsSync;
    }).catch(function (e) {
      state.windowsSync = {at: Date.now(), total: 0, app: 0,
        device: deviceCount || 0, added: 0, updated: 0, pendingTicks: 0,
        error: plainErr(e)};
      updateWindowsLine();
      return null;
    }).then(function (r) { syncing = false; return r; });
  }
  state.syncWindowsNow = syncWindowsNow;
  window.__lpSyncWindowsNow = function () { return syncWindowsNow(true); };

  // Optional auto-backup to Downloads (windows only), at most daily.
  // Each backup is a new timestamped file; prune old ones manually.
  function maybeAutoBackup() {
    try {
      if (localStorage.getItem("lp_windows_autobackup") !== "1") return;
      var last = +localStorage.getItem("lp_windows_autobackup_at") || 0;
      if (Date.now() - last < 24 * 3600 * 1000) return;
      localStorage.setItem("lp_windows_autobackup_at", String(Date.now()));
      exportWindowsToDownloads(null);
    } catch (e) {}
  }

  function exportWindowsToDownloads(btn) {
    var rec = plugin("LivepredRecorder");
    if (!rec || typeof rec.exportWindowsToDownloads !== "function" ||
        typeof window.__lpWindowsSnapshot !== "function") return;
    var snap = window.__lpWindowsSnapshot(true); // Downloads export = full backup incl. seed
    var d = new Date();
    var stamp = d.getFullYear() + ("0" + (d.getMonth() + 1)).slice(-2) + ("0" + d.getDate()).slice(-2) +
      "-" + ("0" + d.getHours()).slice(-2) + ("0" + d.getMinutes()).slice(-2);
    if (btn) btn.disabled = true;
    callPlugin(rec, "exportWindowsToDownloads", {
      json: JSON.stringify(snap, null, 2),
      filename: "livepred-saved-windows-" + stamp + ".json"
    }).then(function (res) {
      var el = document.querySelector("#lpNativeWindowsStatus");
      if (el) el.textContent = "Exported " + (res && res.count != null ? res.count : snap.windows.length) +
        " windows to Downloads" + (res && res.filename ? " (" + res.filename + ")" : "");
    }).catch(function (e) {
      var el = document.querySelector("#lpNativeWindowsStatus");
      if (el) el.textContent = "Export failed: " + plainErr(e);
    }).then(function () { if (btn) btn.disabled = false; });
  }

  // ---- Recorder foreground service toggle (Settings -> Data feeds) ----
  function recorderStatusText(st) {
    if (!st) return "";
    var bits = [];
    bits.push(st.running ? "Recording on (screen off OK)" : "Recording off");
    if (st.tickCount != null) bits.push(st.tickCount + " ticks saved");
    if (st.lastPrice) bits.push("last $" + Math.round(st.lastPrice).toLocaleString());
    if (st.lastAt) bits.push(Math.max(0, Math.round(Date.now() / 1000 - st.lastAt)) + "s ago");
    if (state.lastMerge) bits.push("merged " + state.lastMerge.windows + " window(s), " + state.lastMerge.points + " points");
    return bits.join(" · ");
  }

  function appStatusText() {
    var quotes = !state.native ? "quotes via Worker (web route)"
      : (state.route === "direct" && bridgeOk()) ? "quotes direct" : "quotes via Worker fallback";
    var rec = state.recorderResponds
      ? (state.recorderOn ? "recorder on" : "recorder off")
      : "recorder not detected";
    var bridge = bridgeOk() ? "bridge ok"
      : (plugin("LivepredRecorder") || plugin("CapacitorHttp")) ? "bridge error"
      : "bridge none";
    var win = state.windowsSaved == null ? "windows saved unknown"
      : "windows saved " + state.windowsSaved;
    return "App v" + VERSION + " · detected: " + (state.detectedVia || "none") +
      " · origin " + originText() + " · " + bridge + " · " + rec +
      " · " + win + " · " + quotes +
      (state.initErrors.length ? " · init errors: " + state.initErrors.join("; ") : "");
  }
  // The Quote proxy panel must not claim Cloudflare routing in the app
  // when quotes actually go direct (or fall back) via the native bridge.
  function updateQuoteProxyNote() {
    try {
      var note = document.querySelector('.qp-panel[data-qppanel="off"] .qp-note');
      if (!note) return;
      if (!note.dataset) note.dataset = {};
      if (!note.dataset.lpOrig) note.dataset.lpOrig = note.textContent;
      if (state.native && state.route === "direct") {
        note.textContent = "In the app, public Kalshi quotes go DIRECT from this device — no Cloudflare, no proxy needed. Proxy settings below only matter on the web. Real-money/live routes always use the Worker.";
      } else if (state.native) {
        note.textContent = "In the app, quotes try DIRECT from this device first and fall back to your Cloudflare Worker if direct fails. Real-money/live routes always use the Worker.";
      } else if (shouldShowBox()) {
        note.textContent = "App connection not detected yet — quotes are using the Cloudflare Worker route. See the diagnostic line below and tap Retry.";
      } else {
        note.textContent = note.dataset.lpOrig;
      }
    } catch (e) {}
  }
  state.updateQuoteProxyNote = updateQuoteProxyNote;
  state.appStatusText = appStatusText;

  function updateStatusLine() {
    try {
      var el = document.querySelector("#lpNativeAppStatus");
      if (el) el.textContent = appStatusText();
    } catch (e) {}
    updateQuoteProxyNote();
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  var refreshTimer = null;
  // v75: native recorder tick bootstrap/fallback. The foreground service
  // polls Coinbase+Kalshi natively every ~20s even when WebView WS/REST
  // are dead — hand its last tick to app.js, labeled native-recorder.
  var lastNativeTickAt = 0;
  function pushNativeTick(st) {
    try {
      if (!st || !(+st.lastPrice > 0) || !st.lastAt) return false;
      if (+st.lastAt === lastNativeTickAt) return false;
      lastNativeTickAt = +st.lastAt;
      if (typeof window.__lpNativeTick !== "function") return false;
      return window.__lpNativeTick({
        t: +st.lastAt, p: +st.lastPrice,
        strike: +st.lastStrike || null,
        ya: +st.lastYesAsk || null, yb: +st.lastYesBid || null,
        na: +st.lastNoAsk || null, nb: +st.lastNoBid || null,
        close: +st.lastClose || null, source: "native-recorder"});
    } catch (e) { return false; }
  }
  state.pushNativeTick = pushNativeTick;
  var nativeTickTimer = null;
  function startNativeTickPoll() {
    if (nativeTickTimer) return;
    var pollTick = function () {
      if (document.hidden || !state.native) return;
      var rec = plugin("LivepredRecorder");
      if (!rec || !bridgeOk()) return;
      callPlugin(rec, "getState").then(function (st) {
        state.recorder = st; pushNativeTick(st);
      }).catch(function () {});
    };
    pollTick();
    nativeTickTimer = every(pollTick, 5000);
  }
  state.startNativeTickPoll = startNativeTickPoll;

  function refreshToggle() {
    var toggle = document.querySelector("#lpNativeToggle");
    var status = document.querySelector("#lpNativeStatus");
    if (!toggle || !status) return;
    var rec = plugin("LivepredRecorder");
    state.pluginReady = !!rec && bridgeOk();
    if (!rec || !bridgeOk()) state.recorderResponds = false;
    if (rec && !bridgeOk()) {
      status.textContent = "App bridge error — recording unavailable in this build; update the app. Quotes/AI fall back to Cloudflare.";
      toggle.disabled = true;
      updateStatusLine();
      return;
    }
    if (!rec) {
      // Visible diagnostic instead of a silently missing toggle.
      status.textContent = "Recorder not detected — native plugin has not answered. Tap Retry; if this stays, screenshot the diagnostic line below.";
      toggle.disabled = true;
      updateStatusLine();
      return;
    }
    callPlugin(rec, "getState").then(function (st) {
      state.recorderResponds = true;
      state.recorder = st;
      pushNativeTick(st);
      if (st && st.device) window.__lpNativeDevice = st.device;
      state.recorderOn = !!(st && st.enabled);
      if (st && st.windowsCount != null && state.windowsSaved == null) {
        state.windowsSaved = st.windowsCount;
        state.windowsSavedAt = st.windowsSavedAt || null;
        updateWindowsLine();
      }
      toggle.disabled = false;
      toggle.checked = !!st.enabled;
      status.textContent = recorderStatusText(st);
      updateStatusLine();
    }).catch(function (e) {
      state.recorderResponds = false;
      toggle.disabled = true;
      status.textContent = "Recorder plugin did not answer (" + plainErr(e) + "). Tap Retry.";
      updateStatusLine();
    });
  }


  // ---- App Watchdog + diagnostics cache (v2.1) ----
  // Periodic self-checks; anomalies cached bounded/deduped, safe auto-
  // recovery logged. NEVER arms mirror/kill/auto, never places orders.
  /* lp-watchdog-pure:start */
  function wdScrub(text) {
    return String(text == null ? "" : text)
      .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[key redacted]")
      .replace(/(api[_-]?key|access[_-]?key|private[_-]?key|secret|token|signature|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
      .replace(/\b(sk|csk|gsk)-[A-Za-z0-9_-]{8,}\b/g, "[key redacted]")
      .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]");
  }
  function wdEvaluate(d) {
    d = d || {};
    var app = d.app || {}, rec = d.recorder || {}, nat = d.native || {};
    var cb = app.coinbase || {}, ka = app.kalshi || {}, ai = app.ai || {};
    var lm = app.localModel || {}, au = app.auto || {}, fc = app.forecast || {};
    var ch = app.chart || {}, wk = app.worker || {}, kapi = app.kalshiApi || {};
    var fl = app.fills || {}; var ge = app.graphEvents || {};
    var issues = [];
    function add(id, sev, msg, recovery) { issues.push({id: id, sev: sev, msg: msg, recovery: recovery || null}); }
    if (nat.isNative && !nat.bridgeOk) add("bridge", "critical", "Native bridge error — plugin calls cannot run");
    if (rec.enabled && rec.responds && !rec.running)
      add("recorder-dead", "critical", "Recorder enabled but not running", "ensureRecorder");
    if (rec.running && rec.lastTickAgeS != null && rec.lastTickAgeS > 120)
      add("recorder-stale", "critical", "Recorder ticks stale " + rec.lastTickAgeS + "s" +
        (rec.lastStopReason ? " (last stop: " + rec.lastStopReason + ")" : " (screen-off/app suspended?)"), "ensureRecorder");
    if (rec.pendingTicks > 90)
      add("unmerged", "warn", rec.pendingTicks + " recorder ticks unmerged (merge already attempted)", "merge");
    if (d.syncMismatch && (d.syncMismatchCycles || 0) >= 2)
      add("sync-mismatch", "warn", "Windows sync mismatch persists (" +
        d.syncMismatchCycles + " cycles): " + d.syncMismatch, "sync");
    if (!cb.price || (cb.lastTickAgeS != null && cb.lastTickAgeS > 30))
      add("coinbase-stale", cb.price ? "warn" : "critical",
        "Coinbase feed " + (cb.price ? "stale " + cb.lastTickAgeS + "s" : "has no price"), "reconnect");
    if (ka.mode !== "off" && ka.ageS != null && ka.ageS > 180)
      add("kalshi-stale", "warn", "Kalshi quote stale " + ka.ageS + "s" + (ka.err ? " (" + ka.err + ")" : ""));
    if (fc.stale) add("forecast-stale", "warn",
      "Preserved forecast stale vs live price — remainder regenerated", "refreshForecast");
    if (fc.remainderEnd && fc.price && Math.abs(fc.remainderEnd / fc.price - 1) > 0.0035)
      add("remainder-drift", "warn", "Remainder end >0.35% from live price", "refreshForecast");
    if (ch.range === 15 && ch.span > 1920)
      add("chart-span", "warn", "Window chart span " + Math.round(ch.span / 60) + "m (max 32m)");
    if (ch.range === 15 && ch.ySpanPct != null && ch.ySpanPct > 2)
      add("chart-yscale", "warn", "Window y-axis span " + ch.ySpanPct + "% of price (old extremes?)");
    if (ch.breaks > 6) add("chart-gaps", "info", ch.breaks + " chart segment breaks (gaps/jumps)");
    if (ch.expectedSpan && ch.span && ch.span < ch.expectedSpan * 0.25)
      add("chart-range-span", "warn", "Chart range " + ch.range + "m showing only " + Math.round(ch.span / 60) + "m span (zoomed in — tap Now to reset)");
    if (ch.lastPtDevPct != null && ch.lastPtDevPct > 0.001)
      add("chart-last-point", "warn", "Chart last point " + (ch.lastPtDevPct * 100).toFixed(2) + "% from live price (label detached)");
    if (lm.enabled && lm.ready === false && (d.appAgeS == null || d.appAgeS > 15))
      add("local-model-data-missing", "warn",
        "Local model data missing — local-model-data.js did not load (reinstall/update app; shadow only)");
    else if (lm.enabled && lm.ready && !lm.hasPrediction && (d.appAgeS == null || d.appAgeS > 60))
      add("local-model-idle", "warn", "Local model loaded but not predicting");
    if (ai.configured && ai.err) add("ai-error", "warn", "AI last error: " + String(ai.err).slice(0, 90));
    if (au.mirrorReal && !au.kill)
      add("mirror-armed", "critical", "REAL MONEY mirror armed with kill switch off — not auto-changing, check manually");
    if (app.autoIntent && app.autoIntent.on && !au.on)
      add("auto-off", "warn", "Auto trader intent ON but currently off (not auto-arming)");
    if (fl.simulatedRecent > 0 && fl.simulatedNew !== false)
      add("fill-simulated", "warn", fl.simulatedRecent + " paper fill(s) on stale/model quotes in last hour (simulated, excluded from headline P&L)");
    if (fl.wideSpreadRecent > 0)
      add("fill-wide-spread", "warn", fl.wideSpreadRecent + " paper fill(s) through a too-wide spread in last hour");
    if (fl.realistic === false && fl.legacyRecent > 0)
      add("fill-legacy", "info", "Realistic fills OFF — paper P&L is optimistic (legacy fills)");
    if (ge.err) add("graph-events", "warn", "Graph event detector error: " + String(ge.err).slice(0, 90));
    var ud = au.underdog || {};
    if (ud.on && (!(ud.maxWin > 0) || !(ud.maxDay > 0) || !(ud.stakeFrac > 0) || ud.stakeFrac > 100 || !(ud.lo < ud.hi)))
      add("underdog-caps", "warn", "Underdog entries ON without sane caps (band " + ud.lo + "-" + ud.hi + "c, stake " + ud.stakeFrac + "%, max " + ud.maxWin + "/window " + ud.maxDay + "/day) — check Auto Trader settings");
    var dyn = fc.dynamic || {};
    if (dyn.enabled && dyn.err)
      add("dynamic-forecast", "warn", "Dynamic forecast error: " + String(dyn.err).slice(0, 90), "refreshForecast");
    else if (dyn.enabled && dyn.ageS != null && dyn.ageS > 90)
      add("dynamic-forecast-stale", "warn", "Dynamic forecast stale " + dyn.ageS + "s (v" + (dyn.version || 0) + ")", "refreshForecast");
    if (rec.batteryLevel != null && rec.batteryLevel < 25 && rec.charging === false)
      add("low-battery", "warn", "Battery " + rec.batteryLevel + "% and not plugged in — plug in or recording may stop");
    if (wk.quotaHold) add("worker-quota", "info", "Worker daily-limit hold (local routes cover quotes/recording)");
    if (kapi.lastCheckAt && Date.now() - kapi.lastCheckAt > 86400000)
      add("kalshi-check-stale", "info", "Kalshi API check stale >24h");
    if (d.storagePct != null && d.storagePct > 90)
      add("storage", "warn", "Storage " + Math.round(d.storagePct) + "% full — export a backup");
    return issues;
  }
  // Dedupe/cooldown: same id within cooldown updates count, no new entry.
  function wdLogAdd(log, issue, now, cooldownS) {
    log = Array.isArray(log) ? log.slice() : [];
    var cd = cooldownS || 900;
    for (var i = log.length - 1; i >= 0; i--) {
      if (log[i].id === issue.id && now - log[i].at < cd) {
        log[i] = Object.assign({}, log[i], {count: (log[i].count || 1) + 1, lastAt: now,
          msg: issue.msg, sev: issue.sev});
        return {log: log, added: false};
      }
    }
    log.push({id: issue.id, sev: issue.sev, msg: wdScrub(issue.msg), at: now, lastAt: now, count: 1});
    if (log.length > 200) log = log.slice(-200);
    return {log: log, added: true};
  }
  /* lp-watchdog-pure:end */
  var WD_KEY = "lp_watchdog_log_v1";
  var wdLog = [];
  try { wdLog = JSON.parse(localStorage.getItem(WD_KEY) || "[]"); if (!Array.isArray(wdLog)) wdLog = []; } catch (e) { wdLog = []; }
  var wdLastRun = 0, wdLastClose = null, wdRecovered = {};
  function wdSave() {
    wdLog = wdLog.slice(-200);
    try { localStorage.setItem(WD_KEY, JSON.stringify(wdLog)); } catch (e) {}
    try { if (window.__lpNativeWindowsChanged) window.__lpNativeWindowsChanged(); } catch (e) {}
    renderWatchdog();
  }
  function wdStatus() {
    var recent = wdLog.filter(function (x) { return Date.now() / 1000 - x.lastAt < 3600; });
    var crit = recent.filter(function (x) { return x.sev === "critical"; }).length;
    return {issues: recent.length, critical: crit,
      lastAt: wdLog.length ? wdLog[wdLog.length - 1].lastAt : null, total: wdLog.length};
  }
  function wdRecover(issue) {
    var now = Math.round(Date.now() / 1000);
    if (!issue.recovery || (wdRecovered[issue.id] && now - wdRecovered[issue.id] < 600))
      return Promise.resolve(null);
    wdRecovered[issue.id] = now;
    var act = null;
    try {
      if (issue.recovery === "merge") act = mergeTicks();
      else if (issue.recovery === "sync") act = syncWindowsNow(false);
      else if (issue.recovery === "ensureRecorder") { ensureRecorderRunning(); act = Promise.resolve(true); }
      else if (issue.recovery === "refreshForecast")
        act = Promise.resolve(typeof window.__lpRefreshForecast === "function" && window.__lpRefreshForecast());
      else if (issue.recovery === "reconnect")
        act = Promise.resolve(typeof window.__lpReconnectFeed === "function" && window.__lpReconnectFeed());
    } catch (e) { act = Promise.reject(e); }
    if (!act) return Promise.resolve(null);
    return Promise.resolve(act).then(function () {
      var r = wdLogAdd(wdLog, {id: issue.id + "-recovery", sev: "info",
        msg: "Auto-recovery (" + issue.recovery + ") ran for: " + issue.msg}, now, 600);
      wdLog = r.log; wdSave(); return true;
    }).catch(function (e) {
      var r = wdLogAdd(wdLog, {id: issue.id + "-recovery-failed", sev: "warn",
        msg: "Auto-recovery (" + issue.recovery + ") failed: " + plainErr(e)}, now, 600);
      wdLog = r.log; wdSave(); return false;
    });
  }
  function runWatchdog(force) {
    var now = Math.round(Date.now() / 1000);
    if (!force && now - wdLastRun < 50) return Promise.resolve(wdStatus());
    wdLastRun = now;
    // v66: refresh recorder state + merge backlog BEFORE judging, so a
    // resume-from-suspension snapshot doesn't false-alarm stale/unmerged.
    var pre = Promise.resolve();
    try {
      var rec0 = state.recorder || {};
      var pend0 = pendingTicksOf(rec0);
      var stale0 = rec0.enabled && (!rec0.running ||
        (rec0.lastAt && now - rec0.lastAt > 120));
      if (state.native && pend0 > 15) pre = mergeTicks().catch(function () { return null; });
      else if (state.native && stale0) { ensureRecorderRunning();
        pre = new Promise(function (res) { setTimeout(res, 1500); })
          .then(function () { return mergeTicks().catch(function () { return null; }); }); }
    } catch (e) {}
    // v72: reconcile device/app window counts BEFORE judging — a 1-window
    // gap is normally just the newest save not yet synced. Only a
    // mismatch surviving sync for >=2 watchdog cycles warns.
    var pre2 = pre.then(function () {
      try {
        var app0 = typeof window.__lpHealthData === "function"
          ? window.__lpHealthData() : {};
        var devTot0 = state.windowsSavedTotal != null ? state.windowsSavedTotal : state.windowsSaved;
        var mismatch = state.native && devTot0 != null &&
          app0.windows && app0.windows.count != null &&
          Math.abs(devTot0 - app0.windows.count) > 0; // v6.1.4 any gap: sync/save first, judge after
        if (mismatch) return syncWindowsNow(false).catch(function () { return null; });
      } catch (e) {}
      return null;
    });
    return pre2.then(function () { return runWatchdogInner(now); });
  }
  function runWatchdogInner(now) {
    var app = {};
    try { app = typeof window.__lpHealthData === "function" ? window.__lpHealthData() : {}; } catch (e) {}
    var rec = state.recorder || {};
    var syncMismatch = null;
    try {
      var devTot = state.windowsSavedTotal != null ? state.windowsSavedTotal : state.windowsSaved;
      if (devTot != null && app.windows && app.windows.count != null &&
          Math.abs(devTot - app.windows.count) > 2) // v6.1.4 <=2 = newest saves/dedupe delta, save in flight
        syncMismatch = "device " + devTot + " vs app " + app.windows.count;
    } catch (e) {}
    // Simulated-fill dedupe: only warn when a NEW simulated fill appears,
    // not every minute for the same fill sitting in the last-hour window.
    try {
      var fl0 = app.fills || {};
      var seen = JSON.parse(localStorage.getItem("lp_wd_sim_seen") || "null") || {};
      var latest = fl0.simulatedLatestT || 0;
      fl0.simulatedNew = latest > (seen.latest || 0);
      if (fl0.simulatedNew) localStorage.setItem("lp_wd_sim_seen",
        JSON.stringify({latest: latest, at: now}));
      app.fills = fl0;
    } catch (e) {}
    var syncCycles = 0;
    try {
      syncCycles = syncMismatch
        ? (+localStorage.getItem("lp_wd_sync_cycles") || 0) + 1 : 0;
      localStorage.setItem("lp_wd_sync_cycles", String(syncCycles));
    } catch (e) {}
    var issues = wdEvaluate({
      app: app, appAgeS: (Date.now() - BOOT_AT) / 1000, syncMismatch: syncMismatch,
      syncMismatchCycles: syncCycles,
      native: {isNative: state.native, bridgeOk: bridgeOk()},
      recorder: {responds: state.recorderResponds, enabled: rec.enabled, running: rec.running,
        lastTickAgeS: rec.lastAt ? Math.max(0, now - rec.lastAt) : null,
        pendingTicks: pendingTicksOf(rec),
        batteryLevel: rec.batteryLevel, charging: rec.charging,
        lastStopReason: rec.lastStopReason}
    });
    // Optional low-battery notification, once per day.
    try {
      var lowB = issues.some(function (x) { return x.id === "low-battery"; });
      var notifyOn = !(app.auto && app.auto.lowBatteryNotify === false);
      var dayKey = new Date().toDateString();
      if (lowB && notifyOn && window.Notification &&
          Notification.permission === "granted" &&
          localStorage.getItem("lp_lowbatt_day") !== dayKey) {
        localStorage.setItem("lp_lowbatt_day", dayKey);
        new Notification("Livepred: battery low", {body: "Plug the tablet in or overnight recording may stop."});
      }
    } catch (e) {}
    var chain = Promise.resolve();
    issues.forEach(function (issue) {
      var r = wdLogAdd(wdLog, issue, now, 900);
      wdLog = r.log;
      if (r.added && issue.recovery)
        chain = chain.then(function () { return wdRecover(issue); });
    });
    if (issues.length) wdSave(); else renderWatchdog();
    return chain.then(function () { return wdStatus(); });
  }
  state.runWatchdog = runWatchdog;
  state.watchdogStatus = wdStatus;
  state.watchdogLog = function () { return wdLog.slice(); };
  function renderWatchdog() {
    try {
      var sum = document.querySelector("#lpWatchdogSummary");
      if (sum) {
        var st = wdStatus();
        sum.textContent = st.issues === 0
          ? "Watchdog: OK" + (st.total ? " · " + st.total + " cached (none in last hour)" : " · no issues cached")
          : "Watchdog: " + st.issues + " issue(s) in last hour" +
            (st.critical ? " (" + st.critical + " critical)" : "") +
            (st.lastAt ? " · last " + new Date(st.lastAt * 1000).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}) : "");
      }
      var list = document.querySelector("#lpWatchdogList");
      if (list && !list.hidden) {
        list.innerHTML = "";
        wdLog.slice(-20).reverse().forEach(function (x) {
          var row = el("div", "tiny lp-health-row");
          row.textContent = (x.sev === "critical" ? "❌" : x.sev === "warn" ? "⚠️" : "ℹ️") + " " +
            new Date(x.at * 1000).toLocaleString() + " · " + x.msg +
            (x.count > 1 ? " (×" + x.count + ")" : "");
          list.appendChild(row);
        });
        if (!wdLog.length) list.appendChild(el("div", "tiny", "No issues cached."));
      }
    } catch (e) {}
  }
  function bugReportText() {
    var lines = ["Livepred bug report — App v" + VERSION, new Date().toLocaleString(),
      appStatusText(), "", healthReportText(), "", "Watchdog diagnostics (latest 50):"];
    wdLog.slice(-50).forEach(function (x) {
      lines.push("[" + x.sev.toUpperCase() + "] " + new Date(x.at * 1000).toISOString() +
        " " + x.id + ": " + x.msg + (x.count > 1 ? " (x" + x.count + ")" : ""));
    });
    if (!wdLog.length) lines.push("(none)");
    var app2 = {};
    try { app2 = (typeof window.__lpHealthData === "function" &&
      window.__lpHealthData()) || {}; } catch (e) {
      lines.push("", "Health assembly ERROR: " + ((e && e.message) || e));
    }
    try { lines.push("", (typeof window.__lpSelfCheckText === "function" ?
      window.__lpSelfCheckText() :
      "SELF-CHECK v" + VERSION + " — FAIL: self-check function missing (app.js not loaded/stale)")); }
    catch (e) { lines.push("", "SELF-CHECK v" + VERSION + " — FAIL crashed: " + ((e && e.message) || e)); }
    lines.push("", "Boot / sections / restore / feed",
      "- Boot log: " + (window.__lpBootLog || []).map(function (x) {
        return x.step + (x.err ? " ERROR " + x.err : ""); }).join(" | "),
      "- Sections: " + JSON.stringify(app2.sections || {}),
      "- Restore: " + JSON.stringify(app2.restore || {}),
      "- Feed: " + JSON.stringify(app2.feed || {}),
      "- Price source: " + ((app2.coinbase || {}).source || "none") +
        " · Kalshi source: " + ((app2.kalshi || {}).src || "none"));
    return wdScrub(lines.join("\n"));
  }
  state.bugReportText = bugReportText;


  // ---- Overnight health check ----
  // Pure mapping (synthetic-tested): assembled data -> checks + summary.
  function diedText(rec) {
    if (!rec || !rec.lastStopAt) return "";
    var when = new Date(rec.lastStopAt * 1000).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
    return " · recorder last stopped " + when + (rec.lastStopReason ? " (" + rec.lastStopReason + ")" : "");
  }
  function evaluateHealth(d) {
    d = d || {};
    var checks = [];
    function add(id, label, status, detail, hint, blocker) {
      checks.push({id: id, label: label, status: status, detail: detail || "",
                   hint: hint || "", blocker: !!blocker && status !== "pass"});
    }
    var nat = d.native || {}, rec = d.recorder || {}, app = d.app || {};
    var cb = app.coinbase || {}, ka = app.kalshi || {}, ai = app.ai || {};
    var win = app.windows || {}, lm = app.localModel || {}, au = app.auto || {};
    var fc = app.forecast || {}, wk = app.worker || {};

    if (!nat.isNative) {
      add("bridge", "Native bridge", "fail",
        "not detected (origin " + (nat.origin || "?") + ")",
        "Update/reinstall the app; screenshot the diagnostic line", true);
    } else if (!nat.bridgeOk) {
      add("bridge", "Native bridge", "fail", "bridge error",
        "Update the app — plugin calls cannot run in this build", true);
    } else if (!rec.responds) {
      add("bridge", "Native bridge", "fail", "detected via " + (nat.detectedVia || "?") + ", recorder plugin not answering",
        "Tap Retry app connection", true);
    } else {
      add("bridge", "Native bridge", "pass", "detected via " + (nat.detectedVia || "?") + ", plugin answering");
    }

    if (!rec.responds) {
      add("recorder", "Screen-off recorder", "fail", "not detected",
        "Turn on Background recording above", true);
    } else if (!rec.enabled) {
      add("recorder", "Screen-off recorder", "fail", "off",
        "Turn on Background recording above before sleep", true);
    } else if (!rec.running) {
      // v1.7 lesson: "enabled" alone passed health while the service was
      // dead. Enabled-but-not-running is a blocker, full stop.
      add("recorder", "Screen-off recorder", "fail",
        "enabled but NOT running" + diedText(rec),
        "Toggle recording off/on; if it stays dead, screenshot this", true);
    } else {
      var age = rec.lastTickAgeS;
      var stale = age != null && age > 120;
      add("recorder", "Screen-off recorder", stale ? "fail" : "pass",
        "running" + (rec.uptimeS ? " " + Math.round(rec.uptimeS / 60) + "m" : "") + " · " +
        (rec.ticksStored != null ? rec.ticksStored : rec.tickCount != null ? rec.tickCount : "?") +
        " ticks stored" + (age != null ? " · last tick " + age + "s ago" : "") +
        (rec.pendingTicks ? " · " + rec.pendingTicks + " unmerged" : " · all merged"),
        stale ? "Ticks stale >2m — recorder is stuck; toggle off/on" : "", stale);
    }
    if (rec.responds && rec.enabled) {
      if (rec.persistenceOk === false || rec.watchdogArmed === false) {
        add("recorder-guard", "Recorder persistence/watchdog", "fail",
          "persistence " + (rec.persistenceOk ? "ok" : "UNAVAILABLE") +
          " · watchdog " + (rec.watchdogArmed ? "armed" : "NOT armed"),
          "Update the app; overnight recording is not protected", true);
      } else if (rec.persistenceOk === true) {
        add("recorder-guard", "Recorder persistence/watchdog", "pass",
          "ticks durable on disk · watchdog armed" + diedText(rec));
      }
      if (state.lastMerge && state.lastMerge.recovered) {
        add("recorder-recovery", "Recorder recovery", "pass",
          "recovered " + state.lastMerge.recovered + " window(s) from recorder ticks");
      }
    }
    if (rec.notificationPermission === "denied") {
      add("notify", "Notification permission", "warn", "denied",
        "Allow notifications for Livepred so the recording notice can show");
    } else if (rec.notificationPermission) {
      add("notify", "Notification permission", "pass", rec.notificationPermission);
    }
    if (rec.batteryExempt === false) {
      add("battery-opt", "Battery optimization", "warn", "not exempt — Samsung may kill recording",
        "Settings → Apps → Livepred → Battery → Unrestricted");
    } else if (rec.batteryExempt === true) {
      add("battery-opt", "Battery optimization", "pass", "unrestricted/exempt");
    }
    if (rec.charging === false) {
      add("charging", "Charger", "fail",
        "not plugged in" + (rec.batteryLevel >= 0 ? " · battery " + rec.batteryLevel + "%" : ""),
        "Plug the tablet in for overnight recording", true);
    } else if (rec.charging === true) {
      add("charging", "Charger", "pass",
        "plugged in" + (rec.batteryLevel >= 0 ? " · battery " + rec.batteryLevel + "%" : ""));
    }

    var initErrs = app.initErrors || [], secs = app.sections || {};
    var missingSecs = Object.keys(secs).filter(function (k) { return !secs[k]; });
    if (initErrs.length || missingSecs.length) {
      add("module-init", "Module init", "warn",
        (initErrs.length ? "init errors: " + initErrs.join("; ") : "") +
        (missingSecs.length ? " missing sections: " + missingSecs.join(", ") : ""),
        "Screenshot Settings top + this check; a section builder threw");
    } else if (Object.keys(secs).length) {
      add("module-init", "Module init", "pass", "all sections built, no init errors");
    }
    var warming = d.appAgeS != null && d.appAgeS < 30;
    if (cb.wsOk && cb.lastTickAgeS != null && cb.lastTickAgeS <= 15) {
      add("coinbase", "Coinbase live feed", "pass",
        "WS live · last tick " + cb.lastTickAgeS + "s ago · " +
        (cb.candles ? cb.candles + " candles" : "candles warming up"));
    } else if (cb.price && cb.source === "native-recorder" &&
               cb.lastTickAgeS != null && cb.lastTickAgeS <= 90) {
      add("coinbase", "Coinbase live feed", "warn",
        "price via native recorder (WS/REST down in WebView) · tick " +
        cb.lastTickAgeS + "s ago" + (cb.err ? " · " + cb.err : ""),
        "App is usable on recorder ticks; WS keeps retrying");
    } else if (cb.price) {
      add("coinbase", "Coinbase live feed", "warn",
        "price present via " + (cb.source || "coinbase") + " but WS " +
        (cb.wsOk ? "stale" : "down") +
        (cb.lastTickAgeS != null ? " · last tick " + cb.lastTickAgeS + "s ago" : "") +
        (cb.err ? " · " + cb.err : ""),
        "Check WiFi; feed reconnects automatically");
    } else if (warming) {
      add("coinbase", "Coinbase live feed", "warn",
        "warming up (" + Math.round(d.appAgeS) + "s since launch, no price yet)",
        "Give it a few seconds, then Run checks again");
    } else {
      add("coinbase", "Coinbase live feed", "fail",
        "no live price" + (cb.err ? " — " + cb.err : "") +
        (app.feed ? " · feed " + JSON.stringify(app.feed.coinbase || {}) : ""),
        "Check WiFi connection", true);
    }

    var route = nat.route === "direct" ? "direct from device"
      : ka.mode === "off" ? "off (Coinbase/model only)" : "via Worker/proxy fallback";
    if (ka.mode === "off") {
      add("kalshi", "Kalshi quotes", "warn", "support feed off · strike " +
        (ka.strike ? "$" + Math.round(ka.strike).toLocaleString() : "missing"),
        "Optional — enable in Data feeds for real strikes/quotes");
    } else if (ka.ok && ka.ageS != null && ka.ageS <= 90 && ka.strike) {
      add("kalshi", "Kalshi quotes", ka.src === "native-recorder" ? "warn" : "pass",
        (ka.src === "native-recorder" ? "via native recorder" : route) +
        " · quote " + ka.ageS + "s old · strike $" + Math.round(ka.strike).toLocaleString() +
        (ka.ya != null ? " · YES ask " + (Math.round(ka.ya * 10) / 10) + "¢" : ""));
    } else {
      var kerr = ka.errRaw || ka.err || "no fresh quote";
      if (/429|rate limit/i.test(kerr) && nat.route === "direct")
        kerr = "Kalshi rate limited (429) on the direct device route — not the Cloudflare limit; backing off";
      add("kalshi", "Kalshi quotes", "warn",
        route + " · " + kerr +
        (ka.strike ? " · strike present" : " · strike missing"),
        "App keeps running on Coinbase/model; quotes retry automatically");
    }

    var crec = app.cloudRec || {}, kapi = app.kalshiApi || {};
    if (crec.on === false && nat.isNative) {
      add("cloud-recorder", "Cloud recorder sync", "pass",
        "off — local recording + windows sync active (no Worker polling)");
    } else if (crec.on === true) {
      add("cloud-recorder", "Cloud recorder sync", "warn",
        "on — pulls cloud windows via Worker (can hit rate limits)",
        "Turn off in Settings → Recorder if local recording covers you");
    }
    if (kapi.mirror) {
      add("kalshi-api", "Kalshi Live API", "warn",
        "route " + (kapi.route === "direct" ? "direct (device)" : "via Worker") +
        " · mirror ON (REAL) · kill " + (kapi.kill ? "ON" : "off/unknown") +
        (kapi.balance != null ? " · last balance $" + (kapi.balance / 100).toFixed(2) : " · no balance verified"),
        "Tap Check connection in Settings → Kalshi Live API to verify");
    } else {
      var kstale = kapi.lastCheckAt && (Date.now() - kapi.lastCheckAt > 86400000);
      add("kalshi-api", "Kalshi Live API", kstale ? "warn" : "pass",
        "route " + (kapi.route === "direct" ? "direct (device)" : kapi.route === "worker" ? "via Worker" : "not configured") +
        " · mirror OFF · kill " + (kapi.kill == null ? "unknown until checked" : kapi.kill ? "ON" : "off") +
        " · balance link " + (kapi.link ? "on" : "off") +
        (kapi.balance != null ? " · last balance $" + (kapi.balance / 100).toFixed(2) : " · no balance verified yet") +
        (kapi.lastCheckAt ? " · checked " + new Date(kapi.lastCheckAt).toLocaleString() + (kstale ? " (stale >24h)" : "") : " · never checked") +
        (kapi.quotaHold ? " · Worker quota-held (local/paper unaffected)" : "") +
        " · Tap Check connection to verify keys — mirror stays OFF until balance shows");
    }
    if (wk.quotaHold && nat.isNative && rec.enabled && rec.running) {
      add("worker", "Cloudflare Worker", "pass",
        "daily limit hold — local route covers quotes/recording; Worker features paused (resets 7 PM EST)");
    } else if (wk.quotaHold) {
      add("worker", "Cloudflare Worker", "warn", "daily limit hold — running local-only",
        "Resets 7 PM EST; direct quotes/recording unaffected");
    } else if (d.workerReachable === true) {
      var routeTxt = "";
      try { var rr = wk.routes || {};
        var fmtR = function (o) { return Object.keys(o || {}).sort(function (a, b) {
            return o[b] - o[a]; }).map(function (k) { return k + " " + o[k]; }).join(", "); };
        if (rr.todayTotal != null) routeTxt = " · Worker sends today " + rr.todayTotal +
          (fmtR(rr.today) ? " (" + fmtR(rr.today) + ")" : "") +
          " · last hour " + (rr.hourTotal || 0) +
          (fmtR(rr.hour) ? " (" + fmtR(rr.hour) + ")" : "") +
          " · direct Kalshi quotes don't count";
      } catch (e) {}
      add("worker", "Cloudflare Worker", "pass",
        "reachable" + (routeTxt || (wk.requestsToday != null ? " · " + wk.requestsToday + " Worker sends today from this device" : "")));
    } else if (d.workerReachable === false) {
      add("worker", "Cloudflare Worker", "warn", "unreachable",
        "Sync/AI-proxy/live routes paused; direct quotes still work");
    } else {
      add("worker", "Cloudflare Worker", "warn", "not tested");
    }

    if (!ai.configured) {
      add("ai", "AI advisor", "warn", "not configured",
        "Optional — set endpoint/model/key in Plugins → AI Prediction API");
    } else if (ai.err) {
      add("ai", "AI advisor", "warn", "configured (" + (ai.model || "?") + ") · last error: " + ai.err,
        "Tap Test AI to retry (spends one AI call)");
    } else if (ai.lastCall) {
      add("ai", "AI advisor", "pass",
        "configured (" + (ai.model || "?") + ") · last " + ai.lastCall + " " + (ai.lastConf || "?") + "%" +
        (ai.lastAgeS != null ? " · " + Math.round(ai.lastAgeS / 60) + "m ago" : "") +
        " · memory " + (ai.memory || 0) + " calls");
    } else {
      add("ai", "AI advisor", "warn",
        "configured (" + (ai.model || "?") + ") but no call yet this session",
        "Tap Test AI (spends one AI call) or wait for auto-poll");
    }

    if (state.windowsSaved > 0 && (win.count || 0) < state.windowsSaved &&
        !windowsRestored) {
      add("windows", "Saved windows on device", "warn",
        state.windowsSaved + " windows on device file · " + (win.count || 0) +
        " in app — restore/merge pending, device file kept (not overwritten)",
        "Wait a few seconds / reopen app; if it persists, Import the Downloads windows backup");
      restoreWindows();
    } else if (d.windowsRoundTrip === true) {
      add("windows", "Saved windows on device", "pass",
        (win.count || 0) + " windows · device-file save/load verified" +
        (d.windowsSyncText ? " · " + d.windowsSyncText : "") +
        (win.storage && win.storage.text ? " · " + win.storage.text : "") +
        (d.storageText ? " · " + d.storageText : ""),
        win.storage && win.storage.warn
          ? "Saved-window payload is growing — export a backup; retention is keep-all, nothing auto-deletes" : "");
      if (win.storage && win.storage.warn)
        checks[checks.length - 1].status = "warn";
    } else if (d.windowsRoundTrip === false) {
      add("windows", "Saved windows on device", "fail",
        (win.count || 0) + " windows in app, device-file round-trip failed",
        "Export windows to Downloads as a backup", true);
    } else {
      add("windows", "Saved windows on device", "warn",
        (win.count || 0) + " windows · device file not verified");
    }

    if (!lm.enabled) {
      add("local-model", "Local model", "warn", "turned off in settings");
    } else if (lm.ready && lm.hasPrediction) {
      add("local-model", "Local model", "pass",
        "loaded, predicting · graded " + (lm.graded || 0) + "/100 toward gate" +
        (lm.gatePassed ? " · gate passed (still shadow)" : " · shadow"));
    } else if (lm.ready && warming) {
      add("local-model", "Local model", "warn",
        "warming up (" + Math.round(d.appAgeS) + "s since launch, waiting for price/strike/candles)");
    } else if (lm.ready) {
      add("local-model", "Local model", "warn", "loaded but no prediction (stuck waiting for price/strike)",
        "Check Coinbase/Kalshi feeds above; screenshot if it persists");
    } else {
      add("local-model", "Local model", "fail", "model data not loaded",
        "Update the app; forecast/bootstrap still run");
    }

    var lossLeft = au.dailyLossOn && au.dailyLossLimit > 0
      ? Math.max(0, au.dailyLossLimit + Math.min(0, au.todayPnl || 0)) : null;
    if (au.mirrorReal) {
      add("auto", "Auto trader / money mode", "fail",
        "REAL MONEY mirror armed · auto " + (au.on ? au.mode : "off") +
        " · AI gate " + (au.aiGate || "off") + (au.kill ? " · kill switch ON" : " · kill switch off"),
        "Do not leave real money unattended overnight — switch to PAPER", true);
    } else {
      var modeLabel = {signal: "Signal picks", scalp: "scalp (quick exits — not Signal picks)",
        hold: "hold to close", trend: "trend follow", late: "late entry",
        free: "paper free-fire"}[au.mode] || au.mode;
      add("auto", "Auto trader / money mode", "pass",
        "PAPER · auto " + (au.on ? "on (" + modeLabel + ")" : "off") +
        " · AI gate " + (au.aiGate || "off") +
        (lossLeft != null ? " · daily loss limit $" + (+au.dailyLossLimit).toFixed(2) +
          " · today " + ((au.todayPnl || 0) >= 0 ? "+" : "-") + "$" +
          Math.abs(au.todayPnl || 0).toFixed(2) + " · room $" + lossLeft.toFixed(2)
          : " · daily loss limit off"));
    }

    if (fc.current && fc.next && fc.savedLine) {
      add("forecast", "Forecast", "pass", "current + next preserved, saved line present");
    } else if (fc.current || fc.next) {
      add("forecast", "Forecast", "warn",
        "preserved: " + (fc.current ? "current " : "") + (fc.next ? "next" : "") +
        (fc.savedLine ? " · saved line present" : " · saved line missing"));
    } else {
      add("forecast", "Forecast", "warn", "no preserved forecast yet (builds at window open)");
    }

    var learn = app.learning || d.learning || null;
    if (learn) {
      if (learn.error) add("learning", "Learning loop", "warn", learn.error);
      else add("learning", "Learning loop", "pass",
        (learn.lastRun ? "last run " + new Date(learn.lastRun * 1000).toLocaleString() : "not run yet") +
        (learn.calibrated ? " · calibration v" + learn.calVersion + " applied (grading raw)" : " · raw probabilities"));
    }
    var wd = d.watchdog || null;
    if (wd) {
      if (wd.critical > 0) add("watchdog", "Watchdog", "fail",
        wd.issues + " issue(s) in last hour, " + wd.critical + " critical unresolved",
        "Open Watchdog list below / Copy bug report", true);
      else if (wd.issues > 0) add("watchdog", "Watchdog", "warn",
        wd.issues + " issue(s) in last hour, none critical");
      else add("watchdog", "Watchdog", "pass", "OK · " + (wd.total || 0) + " cached diagnostics");
    }
    // ---- System Readiness tiles (v68): one diagnostic sees everything ----
    var dyn = fc.dynamic || {};
    add("prediction", "Prediction ready",
      fc.current && (dyn.enabled === false || dyn.ageS != null) ? "pass" : "warn",
      "preserved " + (fc.current ? "current" : "missing") +
      (fc.next ? " + next" : "") +
      " · dynamic " + (dyn.enabled === false ? "off" :
        dyn.ageS != null ? "v" + (dyn.version || "?") + " · " + dyn.ageS + "s old" : "waiting") +
      (fc.remainderEnd != null ? " · remainder $" + Math.round(fc.remainderEnd).toLocaleString() : "") +
      (fc.stale ? " · preserved line stale vs live (grading only)" : ""));
    var ent = app.entries || null;
    add("auto-entries", "Auto trade ready",
      au.on ? "pass" : "warn",
      "auto " + (au.on ? "on (" + (au.mode || "signal") + ")" : "OFF") +
      (au.alwaysPaper ? " · Always-trade paper ON" : " · Always-trade off") +
      (ent ? " · entries " + ent.count + "/" + ent.max + " this window" : "") +
      (ent && ent.status ? " · " + ent.status : ""),
      au.on ? "" : "Turn Auto Trader on when you want it trading");
    var ex = app.exitMgr || {};
    add("exit-manager", "Exit manager",
      ex.preset === "off" ? "warn" : "pass",
      "preset " + (ex.preset || "balanced") +
      " · " + (ex.open || 0) + " managed open" +
      (ex.quoteAgeS != null ? " · quote " + ex.quoteAgeS + "s old" : "") +
      (ex.lastCheckAgeS != null ? " · last exit check " + ex.lastCheckAgeS + "s ago" : "") +
      " · checks every tick/quote, exits on Kalshi bid − slip/fees",
      ex.preset === "off" ? "Open bets ride to settlement — pick a preset on the Auto module" : "");
    var rk = app.risk || {};
    var rkWarn = (rk.warnings || []).map(function (x) { return x.text; });
    add("risk-caps", "Risk caps",
      rkWarn.length ? "warn" : "pass",
      "max " + (rk.maxWin != null ? rk.maxWin : 6) + "/window · max open " +
      (rk.maxOpen ? rk.maxOpen : "no cap set") +
      (rk.stakePct != null ? " · stake " + rk.stakePct + "%" : "") +
      (rk.balance != null ? " · paper balance $" + (+rk.balance).toFixed(2) : "") +
      (rk.dailyLossOn ? " · daily loss limit $" + (+rk.dailyLossLimit).toFixed(2) +
        " · today " + ((rk.todayPnl || 0) >= 0 ? "+" : "-") + "$" +
        Math.abs(rk.todayPnl || 0).toFixed(2) : " · daily loss limit OFF"),
      rkWarn.length ? "⚠ " + rkWarn.join(" · ") +
        " — Settings → Safe paper preset (max 3/3, daily loss $2) or set your own caps; nothing auto-changed"
        : "");
    var ge = app.graphEvents || null, ud = au.underdog || {};
    add("learning-systems", "Learning / events / underdog",
      ge && ge.err ? "warn" : "pass",
      "graph events " + (ge ? (ge.err || "tracking") : "n/a") +
      " · underdog entries " + (ud.on ? "ON" : "off (candidates still tracked)") +
      (ud.candidates != null ? " · " + ud.candidates + " candidates" : "") +
      (learn ? " · learning loop " + (learn.error || "ok") : "") +
      " · shadow systems cannot trade until gate + your toggle");
    var stl = app.settle || null;
    add("settlement-timing", "Settlement timing analyzer",
      stl && !stl.err ? "pass" : "warn",
      stl && stl.err ? ("status error: " + stl.err) : stl ? ("shadow only · candidates " + (stl.candidates || 0) +
        " · graded " + (stl.graded || 0) + " (real-quote " + (stl.realGraded || 0) +
        "/100 gate, proxy " + (stl.proxyGraded || 0) + ")" +
        (stl.live ? " · live " + stl.live.side + " lock " +
          Math.round((stl.live.lock || 0) * 100) + "% · " + stl.live.left + "s left" : "") +
        " · snapshots this window " + (stl.snapsThisWindow || 0) +
        (stl.lastSnapAgeS != null ? " · last snapshot " + stl.lastSnapAgeS + "s ago" : "") +
        " · Coinbase proxy average, not BRTI; never trades")
        : "analyzer status unavailable",
      stl && !stl.err ? "" : "Open the app in the last 90s of a window to record snapshots");
    var ctx = app.ctx || null;
    add("market-context", "Market context recorder",
      ctx && !ctx.err ? "pass" : "warn",
      ctx && ctx.err ? ("status error: " + ctx.err) : ctx ? ("shadow only · tags " + ((ctx.live && ctx.live.tags) || []).join(", ") +
        " · snapshots this window " + (ctx.snapsThisWindow || 0) +
        " · windows with context " + (ctx.windowsWithCtx || 0) +
        " · graded events " + (ctx.gradedEvents || 0) +
        " · book " + (ctx.bookAgeS != null ? ctx.bookAgeS + "s old" : (ctx.bookErr || "waiting")) +
        " · cross " + (ctx.crossAgeS != null ? ctx.crossAgeS + "s old" : (ctx.crossErr || "waiting")) +
        " · news " + (ctx.newsCount || 0) + " headlines" +
        (ctx.newsAgeS != null ? " cached " + Math.round(ctx.newsAgeS / 60) + "m ago via " + (ctx.newsRoute || "fetch") : " not fetched yet") +
        " · public data only, likely-driver inference, never trades")
        : "context status unavailable",
      ctx && !ctx.err ? "" : "Open Market Context module; check source toggles in Settings");
    var dna = app.dna || null;
    add("candle-dna", "Candle DNA matcher",
      dna && !dna.err ? "pass" : "warn",
      dna && dna.err ? ("status error: " + dna.err) : dna ? ("shadow only · templates " + (dna.templates || 0) +
        " · forecast stability " + (dna.stability != null ? dna.stability + "%" : "—") +
        " · predicted UP " + (dna.predUp != null ? dna.predUp + "%" : "—") +
        " · graded " + (dna.graded || 0) + "/100 gate" +
        (dna.hitPct != null ? " · hit " + dna.hitPct + "%" : "") +
        " · never trades")
        : "DNA status unavailable",
      dna && !dna.err ? "" : "Open Candle DNA module in Learning");
    var dev = app.device || {};
    add("device-screen", "Device / screen",
      dev.w ? "pass" : "warn",
      (dev.model ? (dev.manufacturer || "") + " " + dev.model +
        " · Android " + (dev.androidRelease || "?") + " · " : "") +
      (dev.w ? dev.w + "x" + dev.h + " @" + (dev.dpr || 1) + "x · " +
        (dev.orientation || "") +
        (dev.multiWindow || dev.split ? " · split-screen" : "") +
        (dev.refreshRate ? " · " + dev.refreshRate + "Hz" : "") +
        (dev.batteryLevel >= 0 || dev.battery != null
          ? " · battery " + (dev.batteryLevel >= 0 ? dev.batteryLevel : dev.battery) +
            "%" + (dev.charging ? " charging" : " not charging") : "") +
        (dev.network ? " · " + dev.network : "") +
        (dev.storageFreeMb != null
          ? " · storage free " + Math.round(dev.storageFreeMb / 1024) + "GB" : "") +
        (dev.ramTotalMb ? " · RAM " + Math.round(dev.ramTotalMb / 1024) + "GB" : "") +
        (dev.webViewVersion ? " · WebView " + dev.webViewVersion : "") +
        (dev.guiPlan ? " · layout " + dev.guiPlan.chosen + " -> " +
          dev.guiPlan.resolved + " (" + dev.guiPlan.why + ")" : "")
        : "screen size unavailable"),
      dev.w ? "" : "Open the app in the foreground and re-run");
    var secs2 = app.sections || {};
    add("updater-importer", "App updates & importer",
      secs2.updater && secs2.importSettings ? "pass" : "warn",
      "updater " + (secs2.updater ? "ready" : "missing") +
      " · universal importer " + (secs2.importSettings ? "ready" : "missing") +
      " · Settings → App updates & files");
    if (ai.accuracy && ai.accuracy.graded) {
      var aiTile = checks.filter(function (c) { return c.id === "ai"; })[0];
      if (aiTile) aiTile.detail += " · accuracy " + ai.accuracy.recentRight + "/" +
        ai.accuracy.recentN + " recent (" + ai.accuracy.graded + " graded)";
    }
    // Tile states in user words.
    checks.forEach(function (c) {
      c.state = c.status === "pass" ? "READY" :
        c.blocker ? "BLOCKED" :
        (c.id === "local-model" && lm.enabled && !lm.gatePassed) ||
        c.id === "learning-systems" || c.id === "settlement-timing" || c.id === "market-context" || c.id === "candle-dna" ? "OFF-SHADOW" : "WARN";
    });
    var blockers = checks.filter(function (c) { return c.blocker; });
    var warns = checks.filter(function (c) { return c.status === "warn"; });
    var fails = checks.filter(function (c) { return c.status === "fail"; });
    // Three separate verdicts. Real money is strict and fail-closed:
    // balance must be verified via Check connection; diagnostic never
    // runs the signed check or arms anything itself.
    var kapi2 = app.kalshiApi || {};
    var realMissing = [];
    if (kapi2.balance == null) realMissing.push("tap Check connection and see your balance");
    if (kapi2.lastCheckAt && Date.now() - kapi2.lastCheckAt > 86400000)
      realMissing.push("Check connection again (last check stale >24h)");
    if (kapi2.authError) realMissing.push("fix Kalshi key error: " + kapi2.authError);
    if (!au.mirrorReal) realMissing.push("arm REAL MONEY deliberately (mirror is OFF)");
    if (au.kill) realMissing.push("turn kill switch off deliberately");
    var paperBlockers = [];
    if (!cb.price) paperBlockers.push("Coinbase live feed: no live price");
    if (au.mirrorReal) paperBlockers.push("REAL MONEY mirror armed — not paper");
    var verdicts = {
      paper: {ready: paperBlockers.length === 0, blockers: paperBlockers},
      overnight: {ready: blockers.length === 0,
        blockers: blockers.map(function (c) { return c.label; })},
      real: {ready: realMissing.length === 0, blockers: realMissing}
    };
    return {
      checks: checks,
      verdicts: verdicts,
      ready: blockers.length === 0,
      blockers: blockers.map(function (c) { return c.label; }),
      warnCount: warns.length, failCount: fails.length,
      summary: "Paper: " + (verdicts.paper.ready ? "READY" : "BLOCKED (" +
          verdicts.paper.blockers.join(", ") + ")") +
        " · Overnight: " + (verdicts.overnight.ready ? "READY" : "NO") +
        " · Real money: " + (verdicts.real.ready ? "READY" :
          "BLOCKED — " + verdicts.real.blockers.join("; ")) +
        " || Ready for overnight: " + (blockers.length ? "NO" : "YES") +
        " — " + warns.length + " warning" + (warns.length === 1 ? "" : "s") +
        (blockers.length ? " · blockers: " + blockers.map(function (c) { return c.label; }).join(", ") : "")
    };
  }
  state.evaluateHealth = evaluateHealth;

  var lastHealth = null, healthRunning = false;
  function scrubReport(t) {
    return String(t || "")
      .replace(/(api[_-]?key|private[_-]?key|token|secret|password|key)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[scrubbed]")
      .replace(/-----BEGIN[\s\S]*?-----END[^-----]*-----/g, "[scrubbed key]")
      .replace(/\b(sk|csk|gsk)-[A-Za-z0-9_-]{8,}\b/g, "[scrubbed key]");
  }
  state.scrubReport = scrubReport;
  function renderHealth(result) {
    lastHealth = result;
    try { localStorage.setItem("lp_readiness_cache", JSON.stringify(
      {at: Date.now(), summary: result.summary,
       verdicts: result.verdicts || null,
       blockers: result.blockers || []})); } catch (e) {}
    try {
      var sum = document.querySelector("#lpHealthSummary");
      if (sum) sum.textContent = result.summary;
      var list = document.querySelector("#lpHealthList");
      if (!list) return;
      list.innerHTML = "";
      result.checks.forEach(function (c) {
        var row = el("div", "tiny lp-health-row");
        var icon = c.status === "pass" ? "✅" : c.status === "warn" ? "⚠️" : "❌";
        row.textContent = icon + " [" + (c.state || c.status.toUpperCase()) + "] " +
          c.label + ": " + c.detail +
          (c.hint ? " — " + c.hint : "");
        list.appendChild(row);
      });
    } catch (e) {}
  }
  function healthReportText() {
    if (!lastHealth) return "Livepred health check: not run yet";
    var lines = ["Livepred system readiness diagnostic — App v" + VERSION,
                 new Date().toLocaleString(), lastHealth.summary, ""];
    lastHealth.checks.forEach(function (c) {
      lines.push("[" + c.status.toUpperCase() + "] " + c.label + ": " + c.detail +
        (c.hint ? " — " + c.hint : ""));
    });
    lines.push("", appStatusText());
    return scrubReport(lines.join("\n"));
  }
  state.healthReportText = healthReportText;

  function runHealthChecks() {
    if (healthRunning) return Promise.resolve(lastHealth);
    healthRunning = true;
    var sum = null;
    try { sum = document.querySelector("#lpHealthSummary"); } catch (e) {}
    if (sum) sum.textContent = "Running checks…";
    var rec = plugin("LivepredRecorder");
    var recState = null, roundTrip = null, workerOk = null, storageText = "";
    var p0 = mergeTicks().catch(function () { return null; }); // merge backlog BEFORE judging
    var p1 = p0.then(function () { return (rec && bridgeOk())
      ? callPlugin(rec, "getState").then(function (st) {
          recState = st; state.recorderResponds = true; state.recorder = st;
          state.recorderOn = !!(st && st.enabled);
        }).catch(function () { state.recorderResponds = false; })
      : Promise.resolve(); });
    var p2 = p1.then(function () {
      // Non-destructive device-file round-trip: save current snapshot, load
      // it back, compare counts. Never clears or replaces user data.
      if (!state.native || !rec || typeof rec.loadWindows !== "function") return null;
      return saveWindowsNow().then(function () {
        return callPlugin(rec, "loadWindows");
      }).then(function (res) {
        var snapCount = null;
        try {
          var snap = typeof window.__lpWindowsSnapshot === "function"
            ? window.__lpWindowsSnapshot() : null;
          snapCount = snap && snap.windows ? snap.windows.length : null;
        } catch (e) {}
        roundTrip = !!(res && res.count != null &&
          (snapCount == null || res.count >= Math.min(snapCount, res.count)) &&
          res.count > 0 || (snapCount === 0 && res && res.count === 0));
        if (res && res.count != null) {
          state.windowsSaved = res.count;
          state.windowsSavedAt = res.savedAt || state.windowsSavedAt;
          updateWindowsLine();
        }
      }).catch(function () { roundTrip = false; });
    });
    var p3 = (function () {
      // Worker reachability without spending quota on auth: 401/200 both
      // prove reachable; 429 = quota; network error = unreachable.
      if (window.__lpQuotaUntil && Date.now() < window.__lpQuotaUntil) {
        workerOk = true; return Promise.resolve(); // quota-held: don't spend a request proving it
      }
      try {
        try { if (window.__lpCountWorkerRequest) window.__lpCountWorkerRequest("/api/status"); } catch (e) {}
        return realFetch(WORKER_BASE + "/api/status", {method: "GET"})
          .then(function (r) { workerOk = r.status !== 429; if (r.status === 429) workerOk = true; })
          .catch(function () { workerOk = false; });
      } catch (e) { workerOk = false; return Promise.resolve(); }
    })();
    var p4 = (function () {
      try {
        if (navigator.storage && navigator.storage.estimate) {
          return navigator.storage.estimate().then(function (est) {
            if (est && est.usage != null) {
              storageText = "storage ~" + Math.round(est.usage / 1048576) + " MB used";
            }
          }).catch(function () {});
        }
      } catch (e) {}
      return Promise.resolve();
    })();
    return Promise.all([p2, p3, p4]).then(function () {
      var app = {};
      try {
        app = typeof window.__lpHealthData === "function" ? window.__lpHealthData() : {};
      } catch (e) { app = {}; }
      var nowS = Math.round(Date.now() / 1000);
      var result = evaluateHealth({
        native: {isNative: state.native, bridgeOk: bridgeOk(),
                 detectedVia: state.detectedVia, origin: originText(), route: state.route},
        recorder: {
          responds: state.recorderResponds,
          enabled: recState ? !!recState.enabled : null,
          running: recState ? !!recState.running : null,
          tickCount: recState ? recState.tickCount : null,
          lastTickAgeS: recState && recState.lastAt ? Math.max(0, nowS - recState.lastAt) : null,
          notificationPermission: recState ? recState.notificationPermission : null,
          batteryExempt: recState ? recState.batteryExempt : null,
          charging: recState ? recState.charging : null,
          batteryLevel: recState ? recState.batteryLevel : null,
          ticksStored: recState ? recState.ticksStored : null,
          pendingTicks: pendingTicksOf(recState),
          persistenceOk: recState ? recState.persistenceOk : null,
          watchdogArmed: recState ? recState.watchdogArmed : null,
          uptimeS: recState ? recState.uptimeS : null,
          lastStopAt: recState ? recState.lastStopAt : null,
          lastStopReason: recState ? recState.lastStopReason : null
        },
        app: app, appAgeS: (Date.now() - BOOT_AT) / 1000, workerReachable: workerOk,
        windowsRoundTrip: roundTrip, storageText: storageText,
        windowsSyncText: windowsStatusText(), watchdog: wdStatus()
      });
      renderHealth(result);
      refreshToggle();
      return result;
    }).catch(function (e) {
      var result = {checks: [], ready: false, blockers: ["health check"],
        warnCount: 0, failCount: 1,
        summary: "Ready for overnight: NO — health check failed: " + plainErr(e)};
      renderHealth(result);
      return result;
    }).then(function (r) { healthRunning = false; return r; });
  }
  state.runHealthChecks = runHealthChecks;

  var ensuring = false;
  function ensureToggle() {
    if (!shouldShowBox() || ensuring) return;
    if (document.querySelector("#lpNativeBox")) return;
    var box = document.querySelector("#qpBox");
    if (!box || !box.parentNode) return; // observer/interval will retry
    ensuring = true;
    try {
      var wrap = el("div", "qp-box");
      wrap.id = "lpNativeBox";
      var head = el("div", "qp-head");
      var headSpan = el("span", null, "Keep running with screen off (app only)");
      headSpan.appendChild(el("small", null,
        "Records BTC + Kalshi quotes every ~20s in the background so saved windows and forecast grading keep filling while the screen is off. Shows a persistent notification. Signed live orders still go through Cloudflare."));
      head.appendChild(headSpan);
      wrap.appendChild(head);

      var row = el("label", "srow");
      var labelSpan = el("span", null, "Background recording");
      var status = el("small", null, "Checking…");
      status.id = "lpNativeStatus";
      labelSpan.appendChild(status);
      row.appendChild(labelSpan);
      var toggle = el("input", "sw");
      toggle.type = "checkbox";
      toggle.id = "lpNativeToggle";
      row.appendChild(toggle);
      wrap.appendChild(row);

      var winStatus = el("div", "tiny", windowsStatusText());
      winStatus.id = "lpNativeWindowsStatus";
      wrap.appendChild(winStatus);

      var exportBtn = el("button", "btn-sec", "Export windows to Downloads");
      exportBtn.type = "button";
      exportBtn.id = "lpNativeExportWindows";
      exportBtn.addEventListener("click", function () { exportWindowsToDownloads(exportBtn); });
      wrap.appendChild(exportBtn);
      var syncBtn = el("button", "btn-sec", "Sync windows now");
      syncBtn.type = "button"; syncBtn.id = "lpNativeSyncWindows";
      syncBtn.addEventListener("click", function () {
        syncBtn.disabled = true;
        mergeTicks().then(function () { return syncWindowsNow(true); })
          .then(function () { syncBtn.disabled = false; refreshToggle(); });
      });
      wrap.appendChild(syncBtn);
      var backupRow = el("label", "srow");
      var backupSpan = el("span", null, "Auto-backup windows to Downloads (daily)");
      backupSpan.appendChild(el("small", null,
        "Windows only. New timestamped file each day — delete old copies manually."));
      backupRow.appendChild(backupSpan);
      var backupToggle = el("input", "sw");
      backupToggle.type = "checkbox"; backupToggle.id = "lpWindowsAutoBackup";
      try { backupToggle.checked = localStorage.getItem("lp_windows_autobackup") === "1"; } catch (e) {}
      backupToggle.addEventListener("change", function () {
        try { localStorage.setItem("lp_windows_autobackup", backupToggle.checked ? "1" : "0"); } catch (e) {}
        if (backupToggle.checked) maybeAutoBackup();
      });
      backupRow.appendChild(backupToggle);
      wrap.appendChild(backupRow);

      var appStatus = el("div", "tiny");
      appStatus.id = "lpNativeAppStatus";
      appStatus.textContent = appStatusText();
      wrap.appendChild(appStatus);

      var retryBtn = el("button", "btn-sec", "Retry app connection");
      retryBtn.type = "button";
      retryBtn.id = "lpNativeRetry";
      retryBtn.addEventListener("click", function () { retryDetection(); });
      wrap.appendChild(retryBtn);

      var healthHead = el("div", "qp-head");
      var hhSpan = el("span", null, "System readiness — full diagnostic");
      hhSpan.appendChild(el("small", null,
        "One check sees everything: auto trade, prediction, Kalshi API, recorder, exit manager, learning. Verdicts for paper / overnight / real money. Never spends an AI call or runs the signed Kalshi check."));
      healthHead.appendChild(hhSpan);
      wrap.appendChild(healthHead);
      var cachedReady = null;
      try { cachedReady = JSON.parse(localStorage.getItem("lp_readiness_cache") || "null"); } catch (e) {}
      var healthSummary = el("div", "tiny", cachedReady && cachedReady.summary
        ? cachedReady.summary + " (cached " +
          Math.max(0, Math.round((Date.now() - cachedReady.at) / 60000)) +
          "m ago — tap Run full diagnostic to refresh)"
        : "Not run yet — tap Run full diagnostic.");
      healthSummary.id = "lpHealthSummary";
      wrap.appendChild(healthSummary);
      var healthList = el("div", null);
      healthList.id = "lpHealthList";
      wrap.appendChild(healthList);
      var runBtn = el("button", "btn-sec", "Run full diagnostic");
      runBtn.type = "button"; runBtn.id = "lpHealthRun";
      runBtn.addEventListener("click", function () { runHealthChecks(); });
      wrap.appendChild(runBtn);
      var testAiBtn = el("button", "btn-sec", "Test AI (spends one call)");
      testAiBtn.type = "button"; testAiBtn.id = "lpHealthTestAi";
      testAiBtn.addEventListener("click", function () {
        if (typeof window.__lpAskAI === "function") {
          Promise.resolve(window.__lpAskAI()).then(function () { runHealthChecks(); })
            .catch(function () { runHealthChecks(); });
        }
      });
      wrap.appendChild(testAiBtn);
      var copyBtn = el("button", "btn-sec", "Copy diagnostic report");
      copyBtn.type = "button"; copyBtn.id = "lpHealthCopy";
      copyBtn.addEventListener("click", function () {
        var text = healthReportText();
        var done = function () { copyBtn.textContent = "Copied ✓"; };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () {});
          } else {
            var ta = document.createElement("textarea");
            ta.value = text; document.body.appendChild(ta);
            ta.select(); document.execCommand("copy"); ta.remove(); done();
          }
        } catch (e) {}
      });
      wrap.appendChild(copyBtn);
      // Live Check (v71): temporary scrubbed diagnostic link the user
      // explicitly shares. Needs worker.js with /api/live-check deployed.
      var lcBox = el("div", "fc-tile");
      lcBox.id = "lpLiveCheckBox";
      lcBox.style.cssText = "display:block;text-align:left;margin:8px 0;padding:10px";
      wrap.appendChild(lcBox);
      var lcHead = el("div", "qp-head");
      var lcSpan = el("span", null, "📡 Share live check");
      lcSpan.appendChild(el("small", null,
        "Creates a temporary link (30 min) with a scrubbed diagnostic snapshot — readiness, recorder, auto, open bets, DNA/context/settlement status, errors. No keys or secrets. Send the link to Muse to check the tablet. Revoke anytime."));
      lcHead.appendChild(lcSpan);
      lcBox.appendChild(lcHead);
      var lcStatus = el("div", "tiny", "Live check: not sharing.");
      lcStatus.id = "lpLiveCheckStatus";
      lcBox.appendChild(lcStatus);
      var lcAutoLabel = el("label", "tiny");
      var lcAuto = document.createElement("input");
      lcAuto.type = "checkbox"; lcAuto.checked = true; lcAuto.id = "lpLiveCheckAuto";
      lcAutoLabel.appendChild(lcAuto);
      lcAutoLabel.appendChild(document.createTextNode(" Auto-refresh snapshot every 45s while sharing"));
      lcBox.appendChild(lcAutoLabel);
      var lcStart = el("button", "btn-sec", "Share live check");
      lcStart.type = "button"; lcStart.id = "lpLiveCheckStart";
      lcStart.addEventListener("click", function () { startLiveCheck(lcStatus, lcAuto); });
      lcBox.appendChild(lcStart);
      var lcCopy = el("button", "btn-sec", "Copy live check link");
      lcCopy.type = "button"; lcCopy.id = "lpLiveCheckCopy"; lcCopy.hidden = true;
      lcCopy.addEventListener("click", function () {
        if (!liveCheck.url) return;
        try { navigator.clipboard.writeText(liveCheck.url); lcCopy.textContent = "Copied ✓"; } catch (e) {}
      });
      lcBox.appendChild(lcCopy);
      var lcStop = el("button", "btn-sec", "Stop + revoke link");
      lcStop.type = "button"; lcStop.id = "lpLiveCheckStop"; lcStop.hidden = true;
      lcStop.addEventListener("click", function () { stopLiveCheck(lcStatus); });
      lcBox.appendChild(lcStop);
      liveCheck.ui = {status: lcStatus, copy: lcCopy, stop: lcStop, start: lcStart};
      var wdHead = el("div", "qp-head");
      var wdSpan = el("span", null, "App Watchdog");
      wdSpan.appendChild(el("small", null,
        "Self-checks every minute: feeds, recorder, sync, forecast/chart coherence, local model, AI, auto safety, quota, bridge. Issues are cached (no keys) with safe auto-recovery. Never arms real money."));
      wdHead.appendChild(wdSpan);
      wrap.appendChild(wdHead);
      var wdSummary = el("div", "tiny", "Watchdog: not run yet");
      wdSummary.id = "lpWatchdogSummary";
      wrap.appendChild(wdSummary);
      var wdList = el("div", null);
      wdList.id = "lpWatchdogList"; wdList.hidden = true;
      wrap.appendChild(wdList);
      var wdToggle = el("button", "btn-sec", "Show issues");
      wdToggle.type = "button"; wdToggle.id = "lpWatchdogToggle";
      wdToggle.addEventListener("click", function () {
        wdList.hidden = !wdList.hidden;
        wdToggle.textContent = wdList.hidden ? "Show issues" : "Hide issues";
        renderWatchdog();
      });
      wrap.appendChild(wdToggle);
      var wdRun = el("button", "btn-sec", "Run watchdog now");
      wdRun.type = "button"; wdRun.id = "lpWatchdogRun";
      wdRun.addEventListener("click", function () { runWatchdog(true); });
      wrap.appendChild(wdRun);
      var wdClear = el("button", "btn-sec", "Clear log");
      wdClear.type = "button"; wdClear.id = "lpWatchdogClear";
      wdClear.addEventListener("click", function () { wdLog = []; wdSave(); });
      wrap.appendChild(wdClear);
      var bugBtn = el("button", "btn-sec", "Copy bug report");
      bugBtn.type = "button"; bugBtn.id = "lpBugReportCopy";
      bugBtn.addEventListener("click", function () {
        var text = bugReportText();
        var done = function () { bugBtn.textContent = "Copied ✓"; };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText)
            navigator.clipboard.writeText(text).then(done).catch(function () {});
          else {
            var ta = document.createElement("textarea");
            ta.value = text; document.body.appendChild(ta);
            ta.select(); document.execCommand("copy"); ta.remove(); done();
          }
        } catch (e) {}
      });
      wrap.appendChild(bugBtn);
      renderWatchdog();
      // Auto-run once shortly after the box first appears.
      later(function () { if (!lastHealth) runHealthChecks(); }, 2500);

      box.parentNode.insertBefore(wrap, box.nextSibling);

      toggle.addEventListener("change", function () {
        var rec = plugin("LivepredRecorder");
        if (!rec) { refreshToggle(); return; }
        toggle.disabled = true;
        var p = callPlugin(rec, toggle.checked ? "start" : "stop");
        Promise.resolve(p).then(function () { return mergeTicks(); }).catch(function (e) {
          status.textContent = "Could not " + (toggle.checked ? "start" : "stop") + " recording: " + plainErr(e);
        }).then(function () { toggle.disabled = false; refreshToggle(); });
      });
      refreshToggle();
      if (!refreshTimer) {
        refreshTimer = every(function () {
          if (!document.hidden) { maybeInit(); ensureToggle(); refreshToggle(); }
        }, 15000);
      }
    } finally {
      ensuring = false;
    }
  }
  // ---- Live Check link (v71) ----
  var liveCheck = {code: null, token: null, url: null, expires: 0, timer: null, ui: null};
  state.liveCheck = liveCheck;
  function liveCheckPayload() {
    var p = null;
    try { p = typeof window.__lpLiveCheckPayload === "function"
      ? window.__lpLiveCheckPayload() : null; } catch (e) {}
    if (!p) p = {kind: "livepred-live-check", at: new Date().toISOString(),
                 report: healthReportText()};
    if (p.report) p.report = scrubReport(p.report);
    p.readinessReport = scrubReport(healthReportText());
    return p;
  }
  function liveCheckFetch(path, opts) {
    return realFetch(WORKER_BASE + path, opts).then(function (r) {
      return r.text().then(function (t) {
        var body = null; try { body = JSON.parse(t); } catch (e) {}
        if (!r.ok) {
          var msg = body && body.error ? body.error :
            (r.status === 404
              ? "Live Check endpoint not found — deploy the v71 worker.js to Cloudflare first, or use Copy diagnostic report."
              : "Live Check failed (HTTP " + r.status + ").");
          throw new Error(msg);
        }
        return body;
      });
    });
  }
  function liveCheckUi(msg) {
    if (!liveCheck.ui) return;
    if (msg) liveCheck.ui.status.textContent = msg;
    var active = !!liveCheck.code;
    liveCheck.ui.copy.hidden = !active;
    liveCheck.ui.stop.hidden = !active;
    liveCheck.ui.start.textContent = active ? "Refresh snapshot now" : "Share live check";
  }
  function pushLiveCheck() {
    if (!liveCheck.code) return Promise.resolve();
    return liveCheckFetch("/api/live-check/" + encodeURIComponent(liveCheck.code) + "/update", {
      method: "POST",
      headers: {"Content-Type": "application/json",
                "X-Live-Check-Token": liveCheck.token},
      body: JSON.stringify({payload: liveCheckPayload()})
    }).then(function () {
      liveCheckUi("Live check sharing until " +
        new Date(liveCheck.expires).toLocaleTimeString() +
        " · updated " + new Date().toLocaleTimeString() +
        " · link: " + liveCheck.url);
    }).catch(function (e) {
      liveCheckUi("Live check update failed: " + plainErr(e) +
        " · link may have expired — tap Share live check again.");
    });
  }
  function startLiveCheck(statusEl, autoBox) {
    if (liveCheck.code) { pushLiveCheck(); return; }
    liveCheckUi("Creating live check link…");
    var prep = lastHealth ? Promise.resolve() : runHealthChecks().catch(function () {});
    prep.then(function () {
      return liveCheckFetch("/api/live-check", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({payload: liveCheckPayload(), ttlMin: 30})
      });
    }).then(function (res) {
      liveCheck.code = res.code; liveCheck.token = res.token;
      liveCheck.url = WORKER_BASE + "/api/live-check/" + res.code;
      liveCheck.expires = res.expires;
      liveCheckUi("Live check sharing until " +
        new Date(liveCheck.expires).toLocaleTimeString() +
        " · send this link: " + liveCheck.url);
      try { navigator.clipboard.writeText(liveCheck.url); } catch (e) {}
      if (liveCheck.timer) clearInterval(liveCheck.timer);
      liveCheck.timer = setInterval(function () {
        if (Date.now() > liveCheck.expires) { stopLiveCheck(null, true); return; }
        if (!autoBox || autoBox.checked) pushLiveCheck();
      }, 45000);
    }).catch(function (e) {
      liveCheckUi("Live check failed: " + plainErr(e) +
        " Fallback: Copy diagnostic report and paste it in chat.");
    });
  }
  function stopLiveCheck(statusEl, expired) {
    var code = liveCheck.code, token = liveCheck.token;
    if (liveCheck.timer) clearInterval(liveCheck.timer);
    liveCheck.code = null; liveCheck.token = null; liveCheck.url = null;
    liveCheck.timer = null;
    liveCheckUi(expired ? "Live check link expired." : "Live check: not sharing (revoked).");
    if (code && !expired) {
      liveCheckFetch("/api/live-check/" + encodeURIComponent(code), {
        method: "DELETE", headers: {"X-Live-Check-Token": token}
      }).catch(function () {});
    }
  }
  state.startLiveCheck = startLiveCheck;
  state.stopLiveCheck = stopLiveCheck;
  state.ensureToggle = ensureToggle;

  // ---- Native direct Kalshi signing (v2.1, real money, fail-closed) ----
  // Key material lives only in Android Keystore-wrapped storage; JS can
  // import/delete/check/order but can never read the key back.
  function kalshiPlugin() { return plugin("LivepredKalshi"); }
  window.__lpKalshi = {
    available: function () { return !!kalshiPlugin() && bridgeOk(); },
    state: function () {
      var k = kalshiPlugin();
      if (!k) return Promise.resolve({configured: false, route: "worker", killed: true});
      return callPlugin(k, "getState").then(function (st) {
        state.kalshiNative = st; return st;
      }).catch(function () { return {configured: false, route: "worker", killed: true}; });
    },
    importKey: function (keyId, pem, caps) {
      var k = kalshiPlugin();
      if (!k) return Promise.reject(new Error("Native Kalshi plugin unavailable — update the app"));
      return callPlugin(k, "importKey", {keyId: keyId, pem: pem,
        maxCount: caps && caps.maxCount, maxMarket: caps && caps.maxMarket,
        maxDay: caps && caps.maxDay});
    },
    deleteKey: function () { return callPlugin(kalshiPlugin(), "deleteKey"); },
    setKill: function (on) { return callPlugin(kalshiPlugin(), "setKill", {on: !!on}); },
    status: function () { return callPlugin(kalshiPlugin(), "status"); },
    order: function (o) { return callPlugin(kalshiPlugin(), "order", o); },
    signedCall: function (method, path) {
      return callPlugin(kalshiPlugin(), "signedCall", {method: method, path: path});
    }
  };
  // Refresh cached native-kalshi state for health/route display.
  later(function () { try { window.__lpKalshi.state(); } catch (e) {} }, 1500);

  // ---- Merge native tick log into saved windows (app.js hook) ----
  var merging = false, mergePromise = null;
  function mergeTicks() {
    var rec = plugin("LivepredRecorder");
    if (!rec || typeof window.__lpNativeMerge !== "function") return Promise.resolve(null);
    if (merging && mergePromise) return mergePromise; // callers await the same merge
    merging = true;
    var since = 0;
    try { since = Math.max(0, (+localStorage.getItem("lp_merged_through") || 0) - 900); } catch (e) {}
    mergePromise = callPlugin(rec, "getTicks", {since: since}).then(function (res) {
      var ticks = (res && res.ticks) || [];
      state.lastTickFetch = {returned: ticks.length, total: res && res.total,
                             error: (res && res.error) || ""};
      if (!ticks.length) return null;
      var out = window.__lpNativeMerge(ticks);
      var maxT = 0;
      ticks.forEach(function (t) { if (+t.t > maxT) maxT = +t.t; });
      out = out || {windows: 0, points: 0};
      out.ticks = ticks.length; out.through = maxT;
      // "Recovered" = windows created/filled from ticks older than 20 min
      // (backlog), so first v1.8 launch reports the overnight rescue.
      out.recovered = out.recoveredWindows || 0;
      state.lastMerge = out;
      try { localStorage.setItem("lp_merged_through", String(maxT)); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent("lp-native-merged", {detail: out})); } catch (e) {}
      if (out.recovered > 0) {
        var el = document.querySelector("#lpNativeStatus");
        if (el) el.textContent = "Recovered " + out.recovered +
          " window(s) from recorder ticks · " + el.textContent;
      }
      // Await markMerged so the getState refresh below (and health/sync
      // counters) see post-merge pending, not the pre-merge backlog.
      return callPlugin(rec, "markMerged", {through: maxT})
        .catch(function () {}).then(function () { return out; });
    }).catch(function (e) {
      state.lastMergeError = plainErr(e); // never silent again
      return null;
    }).then(function (out) {
      // Refresh native state so summary/health see post-merge pending count.
      return callPlugin(rec, "getState").then(function (st) {
        state.recorder = st; state.recorderOn = !!(st && st.enabled);
        state.recorderResponds = true;
      }).catch(function () {}).then(function () { return out; });
    }).then(function (out) {
      merging = false; mergePromise = null;
      if (out && (out.windows > 0 || out.points > 0)) scheduleWindowsSave(250);
      return out;
    });
    return mergePromise;
  }
  state.mergeTicks = mergeTicks;
  function ensureRecorderRunning() {
    var rec = plugin("LivepredRecorder");
    if (rec && typeof rec.ensureRunning === "function" && bridgeOk())
      callPlugin(rec, "ensureRunning").then(function (st) {
        state.recorder = st; state.recorderOn = !!(st && st.enabled);
        state.recorderResponds = true;
      }).catch(function () {});
  }
  state.ensureRecorderRunning = ensureRecorderRunning;
  // Away summary / health await this so they count merged windows.
  window.__lpWaitNativeMerge = function (timeoutMs) {
    if (!state.native) return Promise.resolve(null);
    return Promise.race([
      mergeTicks(),
      new Promise(function (res) { setTimeout(function () { res(null); }, timeoutMs || 8000); })
    ]);
  };

  function killServiceWorker() {
    // A SW registered before late detection could serve stale www in-app.
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          regs.forEach(function (r) { r.unregister(); });
        }).catch(function () {});
      }
      if (window.caches && caches.keys) {
        caches.keys().then(function (keys) {
          keys.forEach(function (k) { caches.delete(k); });
        }).catch(function () {});
      }
    } catch (e) {}
  }

  var initialized = false;
  function step(name, fn) {
    try { fn(); } catch (e) {
      state.initErrors.push(name + ": " + plainErr(e));
      updateStatusLine();
    }
  }
  function init(via) {
    if (initialized) { ensureToggle(); refreshToggle(); return; }
    initialized = true;
    state.native = true;
    state.route = "direct";
    state.detectedVia = via;
    step("service-worker", killServiceWorker);
    step("toggle", ensureToggle);
    step("windows-restore", function () { restoreWindows().then(function () { syncWindowsNow(false); }); });
    step("merge", function () { ensureRecorderRunning(); mergeTicks(); });
    step("native-tick", startNativeTickPoll);
    step("app-plugin", function () {
      var app = plugin("App");
      if (app && app.addListener && bridgeOk()) {
        app.addListener("resume", function () { ensureToggle(); ensureRecorderRunning(); refreshToggle(); startNativeTickPoll(); mergeTicks().then(function () { syncWindowsNow(false); }); runWatchdog(true); });
        app.addListener("pause", function () { syncWindowsNow(false); });
        app.addListener("backButton", function () {
          var openModal = document.querySelector(".modal-bg.open");
          if (openModal) { openModal.classList.remove("open"); return; }
          if (typeof window.__lpGoHome === "function" && window.__lpGoHome()) return;
          if (app.exitApp) { try { app.exitApp(); } catch (e) {} }
        });
      }
    });
    step("splash", function () {
      var splash = plugin("SplashScreen");
      if (splash && splash.hide && bridgeOk()) {
        later(function () { callPlugin(splash, "hide").catch(function () {}); }, 400);
      }
    });
    updateStatusLine();
  }
  state.init = init;

  function maybeInit() {
    if (initialized) return true;
    var v = "";
    try { v = detect(); } catch (e) { state.initErrors.push("detect: " + plainErr(e)); }
    if (v) { init(v); return true; }
    return false;
  }
  function retryDetection() {
    state.initErrors = [];
    var ok = maybeInit();
    ensureToggle();
    refreshToggle();
    if (ok || state.native) { restoreWindows(); mergeTicks(); }
    updateStatusLine();
    return ok;
  }
  state.retryDetection = retryDetection;

  // Boot: render the diagnostic box in plausible app contexts immediately
  // (even before/without detection), watch for settings re-renders, and
  // keep detecting: fast for ~10s, then every 2s indefinitely in app-like
  // contexts. Known web hosts: no box, wrapper stays pass-through.
  step("boot-box", ensureToggle);
  step("observer", function () {
    if (typeof MutationObserver === "function" && document.body) {
      var moTimer = null;
      var mo = new MutationObserver(function () {
        if (document.querySelector("#lpNativeBox")) { mo.disconnect(); return; }
        if (moTimer) return;
        moTimer = setTimeout(function () { moTimer = null; ensureToggle();
          if (document.querySelector("#lpNativeBox")) mo.disconnect(); }, 500);
      });
      mo.observe(document.body, { childList: true, subtree: true });
      state._observer = mo;
    }
  });
  every(function () {
    if (!initialized) maybeInit();
    ensureToggle();
    updateStatusLine();
  }, 15000);
  every(function () { if (state.native && !document.hidden) syncWindowsNow(false); }, 5 * 60 * 1000);
  // v66: merge recorder ticks every 2m while foreground so pending never
  // piles past the watchdog threshold between resumes (was 46-48 recurring).
  every(function () { if (state.native && !document.hidden) mergeTicks(); }, 2 * 60 * 1000);
  every(function () {
    if (document.hidden) return;
    var close = null;
    try { var hd = window.__lpHealthData && window.__lpHealthData();
      close = hd && hd.forecast ? hd.forecast.close : null; } catch (e) {}
    var rollover = close != null && wdLastClose != null && close !== wdLastClose;
    if (close != null) wdLastClose = close;
    runWatchdog(rollover);
  }, 60 * 1000);
  later(function () { runWatchdog(true); }, 8000);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      if (state.native) scheduleWindowsSave(0);
    } else {
      maybeInit(); ensureToggle(); ensureRecorderRunning(); refreshToggle();
      if (state.native) mergeTicks();
      // Readiness auto-refresh on resume, throttled to 5 minutes.
      try { var rc = JSON.parse(localStorage.getItem("lp_readiness_cache") || "null");
        if (!rc || Date.now() - rc.at > 300000) runHealthChecks(); } catch (e) {}
    }
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      maybeInit(); ensureToggle(); refreshToggle();
      if (state.native) restoreWindows();
    });
  }
  if (!maybeInit()) {
    var tries = 0;
    var poll = every(function () {
      tries++;
      if (maybeInit()) { clearInterval(poll); return; }
      if (tries >= 100) {
        clearInterval(poll);
        state.detectionExpired = true;
        if (!state.native) state.route = "web";
        ensureToggle(); // plausible app: box stays with diagnostics
        updateStatusLine();
      }
    }, 100);
  }
})();
