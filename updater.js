/* Livepred updater + universal file importer (v68 / Android v3.2).
   Three doors, one section (Settings -> App updates & files):
   1) Online update check against a static update.json manifest (no /api/*,
      so it never burns Worker quota). Native: download APK to cache, verify
      size + SHA-256 + package + versionCode + signing cert, then launch the
      Android installer -- the user still taps Install (Android rule, no
      silent install for sideloaded apps). Web: check + download link.
   2) Install update from an APK file (native SAF picker, same verification;
      downgrade / signature mismatch blocked).
   3) Universal importer: detect Livepred file type by CONTENT, preview what
      will change, confirm, then apply through the existing validated paths.
   Loaded after app.js/qol.js/learning.js; uses only window.__lp* hooks. */
(function () {
  "use strict";

  /* lp-updater-pure:start — manifest/file logic, extracted verbatim by tests */
  var LP_UPD_PRIMARY = "https://livepred.gokublueslayerio.workers.dev/update.json";
  var LP_UPD_FALLBACK = "https://xan211.github.io/Livepred/update.json";
  var LP_UPD_HOSTS = ["livepred.gokublueslayerio.workers.dev", "xan211.github.io"];
  var LP_SECRET_RE = /api[_-]?key|secret|token|password|private[_-]?key/i;

  function lpUpdHostCheck(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return {ok: false, error: "empty URL"};
    var u;
    try { u = new URL(s); } catch (e) { return {ok: false, error: "not a valid URL"}; }
    if (u.protocol !== "https:") return {ok: false, error: "update URL must be HTTPS"};
    if (u.username || u.password) return {ok: false, error: "update URL must not contain credentials"};
    var known = LP_UPD_HOSTS.indexOf(u.hostname) >= 0;
    return {ok: true, url: u.href, host: u.hostname, known: known,
      warning: known ? "" : "Custom update host (" + u.hostname + ") — only use a host you control; the APK signature check still protects installs."};
  }

  function lpUpdValidateManifest(m, currentCode) {
    if (!m || typeof m !== "object" || Array.isArray(m))
      return {ok: false, error: "update manifest is not a JSON object"};
    if (m.app !== "Livepred")
      return {ok: false, error: "manifest app is not Livepred"};
    if (m.package && m.package !== "app.livepred")
      return {ok: false, error: "manifest package " + m.package + " is not app.livepred"};
    var code = parseInt(m.versionCode, 10);
    if (!isFinite(code) || code <= 0)
      return {ok: false, error: "manifest has no valid versionCode"};
    if (!m.apkUrl || typeof m.apkUrl !== "string")
      return {ok: false, error: "manifest has no apkUrl"};
    var sha = String(m.sha256 || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha))
      return {ok: false, error: "manifest sha256 missing/invalid — refusing unverified APK"};
    var size = parseInt(m.sizeBytes, 10);
    if (!isFinite(size) || size <= 0)
      return {ok: false, error: "manifest sizeBytes missing/invalid"};
    var cur = parseInt(currentCode, 10) || 0;
    return {ok: true, newer: code > cur, same: code === cur, downgrade: code < cur,
      versionCode: code, versionName: String(m.versionName || code),
      webCache: m.webCache || "", apkUrl: m.apkUrl, sha256: sha, sizeBytes: size,
      changelog: Array.isArray(m.changelog) ? m.changelog.map(String).slice(0, 20) : [],
      publishedAt: m.publishedAt || "", mandatory: !!m.mandatory,
      minAndroidSdk: parseInt(m.minAndroidSdk, 10) || 0};
  }

  function lpUpdResolveApk(manifest, manifestUrl) {
    try { return new URL(manifest.apkUrl, manifestUrl).href; }
    catch (e) { return manifest.apkUrl; }
  }

  function lpUpdApkVerdict(info, currentCode) {
    // info: {package, versionCode, signatureOk} from native verification.
    if (!info) return {ok: false, error: "could not read APK info"};
    if (info.package !== "app.livepred")
      return {ok: false, error: "APK package is " + (info.package || "?") + ", not app.livepred — blocked"};
    if (info.signatureOk === false)
      return {ok: false, error: "APK signing certificate does not match the installed app — blocked"};
    var code = parseInt(info.versionCode, 10) || 0, cur = parseInt(currentCode, 10) || 0;
    if (code < cur) return {ok: false, downgrade: true,
      error: "APK is older (v" + (info.versionName || code) + " / code " + code +
        ") than installed (code " + cur + ") — downgrade blocked"};
    if (code === cur) return {ok: false, same: true,
      error: "APK is the same version as installed (code " + cur + ") — nothing to update"};
    return {ok: true, versionCode: code};
  }

  function lpCsvHeader(text) {
    var first = String(text || "").trimStart().split(/\r?\n/)[0] || "";
    return first.split(",").map(function (h) { return h.trim().replace(/^"|"$/g, "").toLowerCase(); });
  }
  function lpCsvRows(text) {
    var lines = String(text || "").trim().split(/\r?\n/);
    return Math.max(0, lines.length - 1);
  }

  // Classify by content, not filename. Returns {kind, data?, error?}.
  function lpClassifyFile(name, text) {
    var t = String(text == null ? "" : text);
    var head = t.trimStart().slice(0, 200);
    if (/\.apk$/i.test(name || "") || head.slice(0, 2) === "PK")
      return {kind: "apk"};
    if (head[0] === "{" || head[0] === "[") {
      var j;
      try { j = JSON.parse(t); } catch (e) {
        return {kind: "invalid", error: "file looks like JSON but does not parse: " + e.message};
      }
      if (Array.isArray(j)) {
        if (j.length && j[0] && (j[0].close != null && (j[0].strike != null || j[0].path != null)))
          return {kind: "windows-json", data: {windows: j}};
        if (j.length && j[0] && (j[0].call || j[0].side) && (j[0].at || j[0].t || j[0].windowClose))
          return {kind: "ai-memory", data: {aiMemory: j}};
        return {kind: "unknown", error: "JSON array, but not saved windows or AI memory"};
      }
      if (j.app === "Livepred" && j.versionCode != null && j.apkUrl)
        return {kind: "manifest", data: j};
      if (j.wallets && Array.isArray(j.wallets.list))
        return {kind: "workspace", data: j};
      if (j.kind === "settings" && j.settings) return {kind: "settings", data: j};
      if (Array.isArray(j.windows)) return {kind: "windows-json", data: j};
      if (Array.isArray(j.windowHistory))
        return {kind: "windows-json", data: {windows: j.windowHistory, forecast: true}};
      if (Array.isArray(j.aiMemory) && !j.wallets) return {kind: "ai-memory", data: j};
      if (j.dynamicForecast && Array.isArray(j.dynamicForecast.snaps))
        return {kind: "dynamic", data: j};
      if (j.learning && typeof j.learning === "object") return {kind: "learning", data: j};
      if (j.settings && typeof j.settings === "object" && !j.wallets)
        return {kind: "settings", data: j};
      return {kind: "unknown", error: "JSON file, but no Livepred settings/wallets/windows/manifest inside"};
    }
    var hdr = lpCsvHeader(t);
    if (hdr[0] === "close" && hdr.indexOf("strike") >= 0)
      return {kind: "windows-csv", rows: lpCsvRows(t)};
    if (hdr.indexOf("contracts") >= 0 && hdr.indexOf("entry_cents") >= 0)
      return {kind: "trades-csv", rows: lpCsvRows(t)};
    return {kind: "unknown", error: "not a recognized Livepred file (expected settings/workspace/windows JSON or CSV, update manifest, or APK)"};
  }

  function lpSecretKeys(obj, depth) {
    var out = [];
    if (!obj || typeof obj !== "object" || (depth || 0) > 2) return out;
    Object.keys(obj).slice(0, 300).forEach(function (k) {
      if (LP_SECRET_RE.test(k) && obj[k]) out.push(k);
      else if (obj[k] && typeof obj[k] === "object" && !Array.isArray(obj[k]))
        out = out.concat(lpSecretKeys(obj[k], (depth || 0) + 1));
    });
    return out;
  }

  function lpDateRange(times) {
    var ts = (times || []).filter(function (x) { return isFinite(+x) && +x > 0; })
      .map(Number).sort(function (a, b) { return a - b; });
    if (!ts.length) return "";
    var f = function (s) { return new Date(s * 1000).toLocaleDateString(); };
    return ts.length === 1 ? f(ts[0]) : f(ts[0]) + " → " + f(ts[ts.length - 1]);
  }

  // Preview: what it is, counts, what changes / what does not. No mutation.
  function lpImportPreview(cls, settingsPlan) {
    var d = cls.data || {}, secrets = lpSecretKeys(d);
    var base = {kind: cls.kind, title: "", lines: [], changes: "", wont: "",
      canApply: true, secretsSkipped: secrets};
    if (cls.kind === "settings") {
      var n = settingsPlan ? settingsPlan.n : Object.keys(d.settings || {}).length;
      base.title = "Settings file";
      base.lines.push(n + " recognized settings will be applied (validated/clamped)");
      if (d.exportedAt) base.lines.push("Exported " + d.exportedAt);
      base.changes = "App/trading/forecast settings change to the file's values; app reloads.";
      base.wont = "Wallets, trades, saved windows and API keys are untouched.";
      if (!n) { base.canApply = false; base.lines.push("No recognized settings — nothing to apply."); }
    } else if (cls.kind === "workspace") {
      var list = d.wallets.list || [];
      var trades = list.reduce(function (s, w) { return s + ((w.data && w.data.pos) || []).length; }, 0);
      base.title = "Workspace / wallet backup";
      base.lines.push(list.length + " wallet(s), " + trades + " trade record(s)");
      base.lines.push("Balances: " + list.map(function (w) {
        return w.name + " $" + (+(w.data && w.data.balance) || 0).toFixed(2); }).join(" · "));
      if (d.exportedAt) base.lines.push("Exported " + d.exportedAt);
      base.changes = "Wallets + settings + AI memory/learning in the file REPLACE current wallets/settings.";
      base.wont = "Saved windows on device stay. API keys in the file are NOT imported.";
    } else if (cls.kind === "windows-json" || cls.kind === "windows-csv") {
      var rows = cls.kind === "windows-csv" ? null : (d.windows || []);
      var n2 = cls.kind === "windows-csv" ? cls.rows : rows.length;
      base.title = "Saved windows (" + (cls.kind === "windows-csv" ? "CSV" : "JSON") + ")";
      base.lines.push(n2 + " window record(s)" +
        (rows ? " · " + lpDateRange(rows.map(function (w) { return w.close; })) : ""));
      base.changes = "Windows merge by close time; duplicates skipped, most-complete path wins.";
      base.wont = "Wallets, settings and trades are untouched.";
      if (!n2) { base.canApply = false; base.lines.push("No windows in file."); }
    } else if (cls.kind === "trades-csv") {
      base.title = "Trades CSV (export-only)";
      base.lines.push(cls.rows + " trade row(s)");
      base.changes = "Nothing — trades CSV is an export/report format; importing it would fabricate wallet history.";
      base.wont = "Everything stays as-is. Use a workspace JSON backup to restore trades.";
      base.canApply = false;
    } else if (cls.kind === "ai-memory") {
      var calls = d.aiMemory || [];
      base.title = "AI memory";
      base.lines.push(calls.length + " AI call record(s)");
      base.changes = "Calls merge into AI memory (deduped, graded history kept).";
      base.wont = "Wallets/settings/windows untouched.";
    } else if (cls.kind === "learning") {
      base.title = "Learning state";
      base.lines.push("Calibration/event/timing learning payload");
      base.changes = "Learning state merges/replaces per Learning Loop import rules.";
      base.wont = "Wallets/settings/windows untouched.";
    } else if (cls.kind === "dynamic") {
      var snaps = (d.dynamicForecast && d.dynamicForecast.snaps) || [];
      base.title = "Dynamic forecast snapshots";
      base.lines.push(snaps.length + " snapshot(s)");
      base.changes = "Snapshots merge (deduped by window+version, capped).";
      base.wont = "Wallets/settings/windows untouched.";
    } else if (cls.kind === "manifest") {
      base.title = "Update manifest";
      base.lines.push("Livepred v" + (d.versionName || "?") + " (code " + d.versionCode + ")");
      base.changes = "Nothing imported — this file only describes an app update.";
      base.wont = "All app data untouched. Use Check for updates / Download & install.";
      base.canApply = false;
    } else if (cls.kind === "apk") {
      base.title = "Android app update (APK)";
      base.lines.push("Verified (package/version/signature) before the installer opens.");
      base.changes = "Android installer opens; you tap Install to confirm.";
      base.wont = "App data/settings/windows stay (install-over update).";
    } else {
      base.title = "Unrecognized file";
      base.lines.push(cls.error || "Unknown format");
      base.changes = "Nothing.";
      base.wont = "Everything stays as-is.";
      base.canApply = false;
    }
    if (secrets.length)
      base.lines.push("Secret-like keys in file will be skipped: " + secrets.join(", "));
    return base;
  }
  /* lp-updater-pure:end */

  var PREF_KEY = "lp_updater_v1";
  var prefs = {autoCheck: true, manifestUrl: "", lastCheck: 0, lastStatus: ""};
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || "{}")); } catch (e) {}
  // v75: sanitize persisted shapes — malformed prefs must never kill buildUI.
  if (typeof prefs.manifestUrl !== "string") prefs.manifestUrl = "";
  if (typeof prefs.lastStatus !== "string") prefs.lastStatus = "";
  prefs.autoCheck = prefs.autoCheck !== false;
  prefs.lastCheck = +prefs.lastCheck || 0;
  function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) {} }
  function toast(msg) { if (window.__lpToast) window.__lpToast(msg); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]; }); }
  function build() { return window.__lpBuild || {web: "?", cache: "?", android: "?", versionCode: 0}; }
  function isNative() { return !!(window.__lpNative && window.__lpNative.native); }
  function plugin() {
    try { return window.Capacitor && window.Capacitor.Plugins &&
      window.Capacitor.Plugins.LivepredUpdater; } catch (e) { return null; }
  }
  function callPlugin(method, args) {
    var p = plugin();
    if (!p) return Promise.reject(new Error("updater plugin not available in this build"));
    try {
      var r = p[method](args || {});
      return Promise.resolve(r);
    } catch (e) { return Promise.reject(e); }
  }
  var currentInfo = null; // {versionName, versionCode, package}
  function refreshCurrent() {
    if (isNative() && plugin()) {
      return callPlugin("getInfo").then(function (info) {
        currentInfo = info; renderStatus(); return info;
      }).catch(function () { return null; });
    }
    currentInfo = {versionName: build().android, versionCode: build().versionCode || 0,
      package: "app.livepred", web: true};
    return Promise.resolve(currentInfo);
  }
  function currentCode() {
    return (currentInfo && currentInfo.versionCode) || build().versionCode || 0;
  }

  var lastManifest = null, lastManifestUrl = "", checking = false, downloading = false;

  function fetchManifest(url) {
    var ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
    var sep = url.indexOf("?") >= 0 ? "&" : "?";
    return fetch(url + sep + "t=" + Date.now(), {cache: "no-store",
      signal: ctl ? ctl.signal : undefined}).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status + " from " + new URL(url).hostname);
      return r.json();
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      throw new Error(e && e.name === "AbortError" ? "timed out reaching " + new URL(url).hostname
        : (e.message || String(e)));
    });
  }

  function checkUpdates(manual) {
    if (checking) return Promise.resolve(null);
    checking = true; renderStatus("Checking for updates…");
    var urls;
    if (prefs.manifestUrl) {
      var hc = lpUpdHostCheck(prefs.manifestUrl);
      if (!hc.ok) { checking = false; renderStatus("Update URL invalid: " + hc.error); return Promise.resolve(null); }
      urls = [hc.url];
    } else urls = [LP_UPD_PRIMARY, LP_UPD_FALLBACK];
    var attempt = function (i, lastErr) {
      if (i >= urls.length) {
        checking = false;
        prefs.lastCheck = Date.now();
        prefs.lastStatus = "Could not check: " + lastErr +
          " (publish update.json + APK to Cloudflare/GitHub Pages first — see setup notes)";
        savePrefs(); renderStatus();
        if (manual) toast("Update check failed: " + lastErr);
        return null;
      }
      return fetchManifest(urls[i]).then(function (m) {
        var v = lpUpdValidateManifest(m, currentCode());
        if (!v.ok) throw new Error(v.error);
        checking = false;
        lastManifest = v; lastManifestUrl = urls[i];
        prefs.lastCheck = Date.now();
        prefs.lastStatus = v.newer
          ? "Update available: v" + v.versionName + " (code " + v.versionCode + ")"
          : "Up to date (v" + (currentInfo ? currentInfo.versionName : build().android) + ")";
        savePrefs(); renderStatus();
        if (v.newer) toast("Livepred update available: v" + v.versionName +
          " — Settings → App updates & files");
        else if (manual) toast("Livepred is up to date");
        return v;
      }).catch(function (e) { return attempt(i + 1, e.message || String(e)); });
    };
    return refreshCurrent().then(function () { return attempt(0, "no manifest"); });
  }

  function downloadAndInstall() {
    if (!lastManifest || !lastManifest.newer) { toast("No newer update found — check first"); return; }
    var apkUrl = lpUpdResolveApk(lastManifest, lastManifestUrl);
    var hc = lpUpdHostCheck(apkUrl);
    if (!hc.ok) { toast("APK URL invalid: " + hc.error); return; }
    if (!isNative() || !plugin()) {
      window.open(apkUrl, "_blank");
      toast("Downloading APK — install it over the current app (don't uninstall)");
      return;
    }
    downloading = true; renderStatus("Downloading update… 0%");
    var listener = null;
    try {
      if (plugin().addListener) listener = plugin().addListener("downloadProgress", function (ev) {
        var pct = ev && ev.total > 0 ? Math.round(ev.done / ev.total * 100) : 0;
        renderStatus("Downloading update… " + pct + "% (" +
          Math.round((ev.done || 0) / 1048576 * 10) / 10 + " MB)");
      });
    } catch (e) {}
    callPlugin("downloadAndInstall", {url: apkUrl, sha256: lastManifest.sha256,
      sizeBytes: lastManifest.sizeBytes}).then(function (res) {
      downloading = false;
      if (listener && listener.remove) listener.remove();
      renderStatus(res && res.installerLaunched
        ? "Verified v" + (res.versionName || "") + " — Android installer open, tap Install to confirm"
        : "Download verified");
      renderStatus();
    }).catch(function (e) {
      downloading = false;
      if (listener && listener.remove) listener.remove();
      var msg = (e && e.message) || String(e);
      renderStatus("Update failed: " + msg);
      toast("Update failed: " + msg);
    });
  }

  function installFromApkFile() {
    if (!isNative() || !plugin()) {
      toast("APK install is Android-app only — on web, download the APK and install it on the tablet");
      return;
    }
    renderStatus("Pick the APK file…");
    callPlugin("pickApk").then(function (info) {
      if (!info || info.cancelled) { renderStatus(); return; }
      var verdict = lpUpdApkVerdict(info, currentCode());
      showPreview({
        title: "Install app update from file?",
        lines: ["Current: v" + (currentInfo ? currentInfo.versionName : "?") +
            " (code " + currentCode() + ")",
          "File: v" + (info.versionName || "?") + " (code " + info.versionCode + ") · " +
            Math.round((info.sizeBytes || 0) / 1048576 * 100) / 100 + " MB",
          "Package: " + info.package + " · signature " +
            (info.signatureOk ? "matches installed app ✓" : "MISMATCH ✗"),
          verdict.ok ? "Android installer will open — you tap Install to confirm. App data stays."
                     : verdict.error],
        canApply: verdict.ok, applyLabel: "Open installer"
      }, function () {
        callPlugin("installApk", {path: info.path}).then(function () {
          renderStatus("Installer open — tap Install to confirm the update");
        }).catch(function (e) { toast("Install failed: " + ((e && e.message) || e)); });
      });
      renderStatus();
    }).catch(function (e) {
      renderStatus("APK pick failed: " + ((e && e.message) || e));
    });
  }

  /* ---------- universal importer ---------- */
  var MAX_FILE = 50 * 1024 * 1024;
  function applyImport(cls, file) {
    var d = cls.data || {};
    if (cls.kind === "settings") {
      var r = window.__lpImportSettingsObject(d);
      if (!r.ok) { toast(r.error); return; }
      toast("Settings imported (" + r.n + ") — wallets untouched · mirror " +
        (r.mirror ? "ON (check!)" : "OFF") + " · auto " + (r.auto ? "ON" : "OFF") + " · reloading…");
      setTimeout(function () { location.reload(); }, 1200);
    } else if (cls.kind === "workspace") {
      var w = window.__lpImportWorkspaceObject(d);
      toast(w.ok ? "Workspace backup imported safely!" +
        (w.hadKey ? " (API key in file was NOT imported)" : "") : w.error);
    } else if (cls.kind === "windows-json" || cls.kind === "windows-csv") {
      if (window.__lpImportWindows) window.__lpImportWindows(file);
      else toast("Windows importer not ready");
    } else if (cls.kind === "ai-memory") {
      var n = window.__lpAiMemoryImport ? window.__lpAiMemoryImport(d.aiMemory || []) : 0;
      toast("AI memory imported (" + n + " new call(s))");
    } else if (cls.kind === "learning") {
      if (window.__lpLearningImport) window.__lpLearningImport(d.learning);
      toast("Learning state imported");
    } else if (cls.kind === "dynamic") {
      var dn = window.__lpImportDynamic
        ? window.__lpImportDynamic((d.dynamicForecast || {}).snaps || []) : 0;
      toast("Dynamic snapshots imported (" + dn + " new)");
    } else if (cls.kind === "apk") {
      installFromApkFile();
    }
  }

  function handleUniversalFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE) {
      toast("File too large (" + Math.round(file.size / 1048576) + " MB, cap 50 MB) — nothing changed");
      return;
    }
    if (/\.apk$/i.test(file.name)) {
      if (isNative()) {
        toast("APK picked — opening verified installer picker…");
        installFromApkFile();
      } else toast("APK install is Android-app only — open this file on the tablet");
      return;
    }
    file.text().then(function (text) {
      var cls = lpClassifyFile(file.name, text);
      var plan = cls.kind === "settings" && window.__lpSettingsImportPlan
        ? window.__lpSettingsImportPlan(cls.data) : null;
      var prev = lpImportPreview(cls, plan);
      showPreview(prev, function () { applyImport(cls, file); });
    }).catch(function (e) { toast("Could not read file: " + (e.message || e)); });
  }

  function showPreview(prev, onApply) {
    closePreview();
    var ov = document.createElement("div");
    ov.id = "lpUpdPreview";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:9999;" +
      "display:flex;align-items:center;justify-content:center;padding:16px";
    var lines = (prev.lines || []).map(function (l) {
      return '<div class="tiny" style="margin:4px 0">' + esc(l) + "</div>"; }).join("");
    ov.innerHTML = '<div class="card" style="max-width:520px;width:100%;max-height:85vh;overflow:auto;padding:16px">' +
      '<div class="sec-t">' + esc(prev.title) + "</div>" + lines +
      (prev.changes ? '<div class="tiny" style="margin-top:8px"><b>Will change:</b> ' + esc(prev.changes) + "</div>" : "") +
      (prev.wont ? '<div class="tiny"><b>Won\'t change:</b> ' + esc(prev.wont) + "</div>" : "") +
      '<div class="qol-bar" style="margin-top:12px;flex-wrap:wrap">' +
      '<button type="button" id="lpUpdExportFirst">Export backup first</button>' +
      (prev.canApply ? '<button type="button" id="lpUpdApply">' + esc(prev.applyLabel || "Import") + "</button>" : "") +
      '<button type="button" id="lpUpdCancel">Cancel</button></div></div>';
    document.body.appendChild(ov);
    ov.querySelector("#lpUpdCancel").onclick = closePreview;
    ov.addEventListener("click", function (e) { if (e.target === ov) closePreview(); });
    var ex = ov.querySelector("#lpUpdExportFirst");
    if (ex) ex.onclick = function () {
      if (window.__lpExportWorkspaceBackup) window.__lpExportWorkspaceBackup();
    };
    var ap = ov.querySelector("#lpUpdApply");
    if (ap) ap.onclick = function () { closePreview(); if (onApply) onApply(); };
  }
  function closePreview() {
    var ov = document.getElementById("lpUpdPreview");
    if (ov) ov.remove();
  }

  /* ---------- UI section ---------- */
  var statusOverride = "";
  function renderStatus(override) {
    if (override != null) statusOverride = override;
    var el = document.getElementById("lpUpdStatus");
    if (!el) return;
    var cur = currentInfo
      ? "v" + currentInfo.versionName + " (code " + currentInfo.versionCode + ")"
      : "v" + build().android;
    var last = prefs.lastCheck
      ? " · last checked " + new Date(prefs.lastCheck).toLocaleString() : " · never checked";
    var html = "<b>Current: " + esc(cur) + " · web " + esc(build().web) +
      " / cache " + esc(build().cache) + "</b>" + esc(last) + "<br>" +
      esc(statusOverride || prefs.lastStatus || "Tap Check now — online updates need update.json + APK published to Cloudflare/GitHub Pages.");
    if (lastManifest && lastManifest.newer) {
      html += "<br><b>Update v" + esc(lastManifest.versionName) + "</b> · " +
        Math.round(lastManifest.sizeBytes / 1048576 * 100) / 100 + " MB" +
        (lastManifest.changelog.length
          ? "<br>" + lastManifest.changelog.map(function (c) { return "• " + esc(c); }).join("<br>")
          : "");
    }
    el.innerHTML = html;
    var dl = document.getElementById("lpUpdDownload");
    if (dl) dl.style.display = lastManifest && lastManifest.newer ? "" : "none";
    var cancel = document.getElementById("lpUpdCancelDl");
    if (cancel) cancel.style.display = downloading ? "" : "none";
    statusOverride = "";
  }

  function buildUI() {
    var set = document.querySelector("#settingsCard .set");
    if (!set) return false;
    if (document.getElementById("lpUpdBox")) return true;
    var box = document.createElement("div");
    box.id = "lpUpdBox";
    box.innerHTML =
      '<div class="set-g">App updates &amp; files</div>' +
      '<div class="tiny" id="lpUpdStatus" style="white-space:normal;margin:6px 0"></div>' +
      '<div class="qol-bar" style="flex-wrap:wrap">' +
      '<button type="button" id="lpUpdCheck">Check for updates</button>' +
      '<button type="button" id="lpUpdDownload" style="display:none">Download &amp; install update</button>' +
      '<button type="button" id="lpUpdCancelDl" style="display:none">Cancel download</button>' +
      '<button type="button" id="lpUpdApk">Install update from APK file</button>' +
      '<label class="btn-sec" style="cursor:pointer">Import Livepred file' +
      '<input type="file" id="lpUpdFile" accept=".json,.csv,.apk,application/json,text/csv" hidden></label>' +
      "</div>" +
      '<label class="srow"><span>Auto-check for updates<small>Once a day on launch/resume; only tells you if a newer version is published</small></span>' +
      '<input type="checkbox" class="sw" id="lpUpdAuto" ' + (prefs.autoCheck ? "checked" : "") + "></label>" +
      '<label class="srow"><span>Update manifest URL<small>Blank = Cloudflare, then GitHub Pages fallback. Custom must be HTTPS.</small></span>' +
      '<input type="url" id="lpUpdUrl" placeholder="' + LP_UPD_PRIMARY + '" value="' + esc(prefs.manifestUrl) +
      '" style="width:min(420px,90%)"></label>' +
      '<div class="tiny" id="lpUpdUrlWarn"></div>' +
      '<div id="lpDevLinkBox" data-devlink="1"><div class="set-g">Developer — Dev Link (Codespaces)</div>' +
      '<div class="tiny" id="lpDevStatus" style="white-space:normal;margin:6px 0"></div>' +
      '<label class="srow"><span>Codespace forwarded URL<small>Run node tools/livepred-dev-link.mjs in your Codespace, forward port 8788, paste its HTTPS URL</small></span>' +
      '<input type="url" id="lpDevUrl" placeholder="https://…-8788.app.github.dev" value="' + esc(dev.url) + '" style="width:min(420px,90%)"></label>' +
      '<label class="srow"><span>Pairing code<small>Printed by the script in the Codespace terminal. Stored on device only.</small></span>' +
      '<input type="password" id="lpDevToken" autocomplete="off" style="width:min(220px,60%)"></label>' +
      '<div class="qol-bar" style="flex-wrap:wrap">' +
      '<button type="button" id="lpDevConnect">Connect Dev Link</button>' +
      '<button type="button" id="lpDevDisconnect">Disconnect</button>' +
      '<button type="button" id="lpDevSend">Send diagnostic now</button>' +
      '<button type="button" id="lpDevCheck">Run code checks</button></div></div>' +
      '<div class="tiny">Android always asks you to tap Install — no silent updates. ' +
      "Import Livepred file auto-detects settings / workspace backup / saved windows / AI memory / " +
      "learning / dynamic / update manifest and previews before changing anything.</div>";
    set.prepend(box);
    box.querySelector("#lpUpdCheck").onclick = function () { checkUpdates(true); };
    box.querySelector("#lpUpdDownload").onclick = downloadAndInstall;
    box.querySelector("#lpUpdCancelDl").onclick = function () {
      callPlugin("cancelDownload").catch(function () {});
      downloading = false; renderStatus("Download cancelled");
    };
    box.querySelector("#lpUpdApk").onclick = installFromApkFile;
    box.querySelector("#lpUpdFile").onchange = function (e) {
      var f = e.target.files[0]; e.target.value = ""; handleUniversalFile(f);
    };
    box.querySelector("#lpUpdAuto").onchange = function (e) {
      prefs.autoCheck = !!e.target.checked; savePrefs();
    };
    box.querySelector("#lpUpdUrl").onchange = function (e) {
      var v = e.target.value.trim();
      var warn = box.querySelector("#lpUpdUrlWarn");
      if (!v) { prefs.manifestUrl = ""; savePrefs(); warn.textContent = ""; return; }
      var hc = lpUpdHostCheck(v);
      if (!hc.ok) { warn.textContent = "⚠ " + hc.error + " — keeping previous URL"; return; }
      prefs.manifestUrl = hc.url; savePrefs();
      warn.textContent = hc.warning ? "⚠ " + hc.warning : "";
    };
    // Account area: same universal door next to existing import buttons.
    var accBtn = document.getElementById("accImportJsonBtn");
    if (accBtn && !document.getElementById("lpUpdAccFile")) {
      var lab = document.createElement("label");
      lab.className = "btn-sec"; lab.style.cursor = "pointer";
      lab.innerHTML = 'Import Livepred file<input type="file" id="lpUpdAccFile" ' +
        'accept=".json,.csv,.apk,application/json,text/csv" hidden>';
      accBtn.after(lab);
      lab.querySelector("input").onchange = function (e) {
        var f = e.target.files[0]; e.target.value = ""; handleUniversalFile(f);
      };
    }
    box.querySelector("#lpDevConnect").onclick = devConnect;
    box.querySelector("#lpDevDisconnect").onclick = devDisconnect;
    box.querySelector("#lpDevSend").onclick = function () {
      if (!dev.connected) { dev.lastStatus = "connect first"; devRender(); return; }
      devSendDiagnostic(); };
    box.querySelector("#lpDevCheck").onclick = devRunChecks;
    devRender();
    renderStatus();
    try { if (window.__lpBoot) window.__lpBoot("updater section built"); } catch (e) {}
    return !!document.getElementById("lpUpdBox");
  }
  window.__lpUpdBuildUI = buildUI;

  function maybeAutoCheck() {
    if (!prefs.autoCheck) return;
    if (Date.now() - (prefs.lastCheck || 0) < 24 * 3600 * 1000) return;
    checkUpdates(false);
  }

  function init() {
    try { buildUI(); } catch (e) {
      window.__lpUpdInitErrors = window.__lpUpdInitErrors || [];
      window.__lpUpdInitErrors.push("updater buildUI: " + ((e && e.message) || e));
      try { if (window.__lpBoot) window.__lpBoot("updater section", e); } catch (e2) {}
    }
    var tries = 0;
    var iv = setInterval(function () {
      if (document.hidden) return; // v6.3.2 perf: no poll while hidden
      tries++;
      try { if (buildUI() || tries > 40) clearInterval(iv); }
      catch (e) {
        window.__lpUpdInitErrors = window.__lpUpdInitErrors || [];
        if (!window.__lpUpdInitErrors.length)
          window.__lpUpdInitErrors.push("updater buildUI: " + ((e && e.message) || e));
        if (tries > 40) clearInterval(iv);
      }
    }, 500);
    refreshCurrent().then(function () { renderStatus(); maybeAutoCheck(); });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) maybeAutoCheck();
    });
  }
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", init);
  else init();


  /* lp-devlink-pure:start — Dev Link (v68, developer-only, default OFF).
     Codespace companion receives scrubbed diagnostics + runs allowlisted
     checks. Never sends API keys/tokens/private keys/wallet backups. */
  function lpDevScrub(v) {
    if (Array.isArray(v)) return v.map(lpDevScrub);
    if (v && typeof v === "object") {
      var out = {};
      Object.keys(v).forEach(function (k) {
        if (/api[_-]?key|private|secret|password|token|authorization/i.test(k)) return;
        out[k] = lpDevScrub(v[k]);
      });
      return out;
    }
    if (typeof v === "string")
      return v.replace(/(api[_-]?key|private[_-]?key|token|secret|password|key)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[scrubbed]")
        .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[scrubbed key]")
        .replace(/\b(sk|csk|gsk)-[A-Za-z0-9_-]{8,}\b/g, "[scrubbed key]");
    return v;
  }
  function lpDevUrlCheck(u) {
    try {
      var x = new URL(String(u || "").trim());
      if (x.protocol !== "https:" && x.hostname !== "localhost" &&
          x.hostname !== "127.0.0.1")
        return {ok: false, error: "Dev Link URL must be HTTPS (Codespace forwarded URL)"};
      if (x.username || x.password)
        return {ok: false, error: "Remove credentials from the URL"};
      return {ok: true, url: x.origin};
    } catch (e) { return {ok: false, error: "Paste the Codespace forwarded HTTPS URL"}; }
  }
  function lpDevVersionMismatch(app, repo) {
    if (!app || !repo) return {mismatch: false, note: "version unknown"};
    var parts = [];
    if (repo.webCache && app.webCache && repo.webCache !== app.webCache)
      parts.push("web cache app " + app.webCache + " vs repo " + repo.webCache);
    if (repo.android && app.appVersion && String(repo.android) !== String(app.appVersion))
      parts.push("app v" + app.appVersion + " vs repo v" + repo.android);
    return {mismatch: parts.length > 0,
      note: parts.length ? "MISMATCH: " + parts.join(" · ") : "versions match repo"};
  }
  /* lp-devlink-pure:end */

  var DEV_KEY = "lp_devlink_v1";
  var dev = {url: "", token: "", connected: false, lastSync: 0, lastStatus: ""};
  try { Object.assign(dev, JSON.parse(localStorage.getItem(DEV_KEY) || "{}")); } catch (e) {}
  if (typeof dev.url !== "string") dev.url = "";
  if (typeof dev.token !== "string") dev.token = "";
  if (typeof dev.lastStatus !== "string") dev.lastStatus = "";
  dev.connected = false; // never auto-connect on launch; explicit tap only
  var devTimer = null;
  function devSave() { try { localStorage.setItem(DEV_KEY, JSON.stringify(
    {url: dev.url, token: dev.token})); } catch (e) {} }
  function devRender() {
    var el = document.getElementById("lpDevStatus");
    if (!el) return;
    el.textContent = "Dev Link: " + (dev.connected ? "CONNECTED" : "off") +
      (dev.lastSync ? " · last sync " + new Date(dev.lastSync).toLocaleTimeString() : "") +
      (dev.lastStatus ? " · " + dev.lastStatus : "") +
      " · diagnostics only — not remote control/trading; native code cannot hot-update";
  }
  function devFetch(path, body) {
    return fetch(dev.url + path, {method: body ? "POST" : "GET",
      headers: {"Content-Type": "application/json", "x-devlink-token": dev.token},
      body: body ? JSON.stringify(lpDevScrub(body)) : undefined})
      .then(function (r) { return r.json().catch(function () { return {}; })
        .then(function (j) { if (!r.ok) throw new Error(j.error || ("HTTP " + r.status)); return j; }); });
  }
  function devDiagnosticPayload() {
    var readiness = null, watchdog = [];
    try { readiness = JSON.parse(localStorage.getItem("lp_readiness_cache") || "null"); } catch (e) {}
    try { watchdog = JSON.parse(localStorage.getItem("lp_watchdog_log_v1") || "[]").slice(-50); } catch (e) {}
    return {kind: "livepred-diagnostic", at: new Date().toISOString(),
      appVersion: build().android, web: build().web, webCache: build().cache,
      readiness: readiness, watchdog: watchdog,
      report: (window.__lpNative && window.__lpNative.healthReportText)
        ? window.__lpNative.healthReportText() : ""};
  }
  function devSendDiagnostic() {
    if (!dev.connected) return Promise.resolve();
    return devFetch("/diagnostic", devDiagnosticPayload()).then(function (j) {
      dev.lastSync = Date.now();
      dev.lastStatus = "diagnostic saved in Codespace" +
        (j.mismatch ? " · " + j.mismatch.note : "");
      devRender();
    }).catch(function (e) {
      dev.lastStatus = "send failed: " + e.message; devRender();
    });
  }
  function devConnect() {
    var urlEl = document.getElementById("lpDevUrl");
    var tokEl = document.getElementById("lpDevToken");
    var chk = lpDevUrlCheck(urlEl ? urlEl.value : dev.url);
    if (!chk.ok) { dev.lastStatus = chk.error; devRender(); return; }
    dev.url = chk.url;
    dev.token = (tokEl && tokEl.value.trim()) || dev.token;
    if (!dev.token) { dev.lastStatus = "paste the pairing code from the Codespace terminal"; devRender(); return; }
    devSave();
    devFetch("/pair", {appVersion: build().android, webCache: build().cache})
      .then(function (j) {
        dev.connected = true; dev.lastSync = Date.now();
        dev.lastStatus = "paired · repo " + (j.branch || "?") + " @ " +
          (j.commit || "?") + " · " + lpDevVersionMismatch(
            {appVersion: build().android, webCache: build().cache}, j.repo).note;
        devRender(); devSendDiagnostic();
        if (devTimer) clearInterval(devTimer);
        devTimer = setInterval(function () {
          devFetch("/status").then(function () {
            dev.lastSync = Date.now(); devRender();
          }).catch(function (e) {
            dev.lastStatus = "heartbeat lost: " + e.message +
              " (Codespace must stay running)"; devRender();
          });
        }, 30000);
      }).catch(function (e) {
        dev.connected = false;
        dev.lastStatus = "connect failed: " + e.message; devRender();
      });
  }
  function devDisconnect() {
    dev.connected = false; dev.token = ""; devSave();
    if (devTimer) { clearInterval(devTimer); devTimer = null; }
    var tokEl = document.getElementById("lpDevToken");
    if (tokEl) tokEl.value = "";
    dev.lastStatus = "disconnected, pairing code cleared"; devRender();
  }
  function devRunChecks() {
    if (!dev.connected) { dev.lastStatus = "connect first"; devRender(); return; }
    dev.lastStatus = "running allowlisted checks in Codespace…"; devRender();
    devFetch("/check", {}).then(function (j) {
      dev.lastSync = Date.now();
      dev.lastStatus = "checks: " + (j.results || []).map(function (r) {
        return r.name + " " + (r.ok ? "PASS" : "FAIL"); }).join(" · ");
      devRender();
    }).catch(function (e) { dev.lastStatus = "check failed: " + e.message; devRender(); });
  }

  window.__lpUpdater = {check: checkUpdates, classify: lpClassifyFile,
    preview: lpImportPreview, validateManifest: lpUpdValidateManifest,
    hostCheck: lpUpdHostCheck, apkVerdict: lpUpdApkVerdict,
    devScrub: lpDevScrub, devUrlCheck: lpDevUrlCheck,
    devVersionMismatch: lpDevVersionMismatch,
    devState: function () { return {connected: dev.connected, hasToken: !!dev.token}; },
    devAsk: function (question, includeDiag, prompt) {
      if (!dev.connected) return Promise.reject(new Error("Dev Link not connected"));
      var payload = {question: question, prompt: prompt};
      if (includeDiag) payload.diagnostic = devDiagnosticPayload();
      return devFetch("/question", payload);
    },
    devPollResponse: function () {
      if (!dev.connected) return Promise.reject(new Error("Dev Link not connected"));
      return devFetch("/response");
    }};
})();
