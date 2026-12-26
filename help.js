// Livepred Help & Guides + Claude panel (v68). Offline bundled guides,
// plain language, searchable. Claude panel default OFF; suggestions only —
// it can never arm mirror, place orders, or change caps.
(function () {
  "use strict";
  /* lp-help-pure:start */
  var LP_GUIDES = [
    {id: "beginner", cat: "Getting started", title: "Beginner mode & glossary",
     body: "Beginner mode is for learning: plain-English tiles, a first-run guide, a tap-a-word glossary (supply/demand zones, edge, confluence, grade, calibration, shadow, probe), and safe paper defaults — mirror OFF, Signal picks, small caps, daily-loss ON. It never enables real money. Long-press any text in the app to select and copy it; Proof Center and diagnostics have Copy buttons.",
     steps: ["Settings → Modules → Beginner mode ON (or tap Start Beginner on the Beginner Guide card)", "Read the grade: A/B maybe, C = WAIT", "Check confluence: 8+/11 agree is strong, split = chop", "Paper trade until Proof Center shows proof after fees"]},
    {id: "start", cat: "Getting started", title: "Getting started & paper safety",
     body: "Livepred predicts Kalshi's 15-minute BTC UP/DOWN windows. Start in PAPER mode — fake money, real prices. Nothing you tap in paper mode can spend real money. Real money only happens if you deliberately arm REAL MONEY after Check connection shows your balance.",
     steps: ["Check the top toggle says PAPER", "Watch a few windows: forecast, local model, Call Maker", "Turn Auto Trader on in paper to collect data", "Read System Readiness before sleeping or arming anything"]},
    {id: "install", cat: "App", title: "Android install, update & importer",
     body: "Install the APK over the old version — never uninstall first or app data (windows, keys) is wiped. Android always asks you to tap Install; there are no silent updates. Settings → App updates & files can check online, install from an APK file, and import any Livepred file (it detects settings / workspace / windows / AI memory and previews first).",
     steps: ["Download the new APK", "Tap it, choose Install / Update (not uninstall)", "Open the app, check Settings → App updates & files shows the new version", "Import files there too — preview shows what will change"]},
    {id: "settings-import", cat: "App", title: "Settings import",
     body: "The safe settings file turns Auto OFF, Signal picks, Always-trade OFF, mirror OFF. Importing settings never touches wallets or API keys. Export your current settings first if you want a way back.",
     steps: ["Settings → Export settings (backup)", "Settings → App updates & files → Import Livepred file", "Check the preview, tap Import", "Verify PAPER + mirror OFF + Auto OFF, then turn Auto on yourself"]},
    {id: "auto", cat: "Trading", title: "Auto Trader, Always-trade & Exit Manager",
     body: "Signal picks waits for edge. Paper free-fire + Always-trade fills up to Max bets/window, spaced out, AI veto bypassed — for collecting data, paper only. Changing Max mid-window works immediately. Exit Manager pulls auto bets on the real Kalshi bid minus slippage/fees: Balanced pulls at −35% of stake, takes profit +80%, and locks profit after giving back 40% of the peak. It checks every price tick and quote update (~3s quotes with a position open, ~2s in the last 2 minutes). A thin or collapsing bid can still fill worse than the trigger — that is the real market.",
     steps: ["Auto module: pick mode + Max bets/window", "Exit manager preset: Balanced is the default", "Status line shows entries x/max, next entry or exact blocker", "Journal shows exit reason, peak, giveback, quote age"]},
    {id: "settlement", cat: "Trading", title: "Settlement Timing Analyzer",
     body: "Kalshi settles on the average price over the final 60 seconds. This shadow analyzer tracks that running average (Coinbase proxy, not the BRTI feed), how far price must move to flip the outcome, and whether the quote still leaves edge after ask + slippage + fees. Candidates are recorded and graded, never traded. High win rate on expensive favorites can still lose money after fees — the favorite-trap stats show that plainly.",
     steps: ["Watch the Settlement Timing module in the last 90 seconds", "Lock % = chance the average finishes on that side; flip needs = average price required to change it", "Candidate live = lock high and edge after fees clears your threshold", "Gate: 100+ graded real-quote candidates + positive net + your toggle before any trade influence"]},
    {id: "layout", cat: "App", title: "Layout: Balanced, Modules, Graph Focus",
     body: "Balanced is the default current layout. Modules shows the module wall. Graph Focus keeps the graph sticky with Trade, Prediction, Auto, Learning and System slides, buy buttons under the graph, open bets always visible on every slide, and a bottom status strip. Switching layout never changes trades, settings or data — same modules, grouped.",
     steps: ["Settings → Layout → Layout mode", "Pick Graph Focus", "Tap slides on the right (or below the graph on narrow/split screen)", "Open bets strip stays visible on every slide", "Pick Balanced any time to go back"]},
    {id: "context", cat: "Trading", title: "Market Context Recorder & news",
     body: "Shadow recorder that tags graph moves with public context: Coinbase aggressive buy/sell flow and large prints, order-book depth/imbalance/walls, Kalshi quote velocity and who repriced first, Kraken/Bitstamp cross-exchange premium, and relevant public RSS headlines (Cointelegraph, CoinDesk, Bitcoin Magazine, Federal Reserve; headline + link only, refreshed about every 12 minutes). It infers a likely driver with evidence and confidence — never proof of cause, never insider knowledge, never trades. Tags are graded against reversal hold, final direction, forecast miss size and shadow fade/follow after costs. News works in the Android app; a browser may block RSS (CORS) and the module says so plainly.",
     steps: ["Watch Market Context module: flow, book, Kalshi, cross-exchange, news tiles", "Likely driver line shows evidence — treat it as a hypothesis", "Mark event now when you see news the feeds missed", "Settings toggles per source; optional custom public HTTPS RSS URL", "Tag stats need 20+ graded events before they mean anything"]},
    {id: "dna", cat: "Models", title: "Candle DNA fingerprint matcher",
     body: "Each 15-minute window is 15 candle segments. DNA encodes every segment (direction, body/wick size, position vs strike, context tags) for actual price, the preserved forecast and the dynamic forecast, then scans saved windows like a fingerprint: which past windows match what the graph is doing so far, how stable the forecast segments are, and which swapped segment would make the forecast match reality. Hollow dashed candles on the chart are preserved forecast candles — frozen at window open for honest grading, they never change (red X = that minute missed). Solid candles are actual. Pink-outlined dynamic forecast candles are the gradually-changing layer: they regenerate from the dynamic forecast as price moves. If preserved candles fade grey, they were invalidated by a breakout/drift and the dynamic layer is the live one. Settings → Forecast candle layer: Both / Dynamic only / Preserved only. Dynamic candles are graded separately by horizon; preserved grading is never rewritten. DNA is shadow only and never trades. v3.5 fixed DNA shadow quote units (saved quote_up is a fraction) and regrades/excludes pre-fix shadow values.",
     steps: ["Candle DNA module (Learning slide): strip = 15 segments matched/partial/mismatch/forecast", "Stability % = actual vs preserved forecast segment match", "Swap check shows which forecast segment is wrong and what shape fits", "Predicted completion comes from top matching saved windows — thin data until many templates/grades", "Gate: 100+ graded + beats model/quote after costs + your toggle before any influence"]},
    {id: "readiness", cat: "Trading", title: "System Readiness diagnostic",
     body: "One check sees everything: auto trade, prediction, Kalshi API, recorder, exit manager, learning. Three verdicts: Ready for paper, Ready for overnight, Ready for real money (strict — blocked until Check connection shows your balance and you arm deliberately). It never spends an AI call or runs the signed Kalshi check by itself.",
     steps: ["Settings → Data feeds → System readiness", "Tap Run full diagnostic", "Fix BLOCKED items first — each says exactly what to do", "Copy diagnostic report to share (secrets scrubbed)"]},
    {id: "recorder", cat: "Data", title: "Recorder, overnight & saved windows",
     body: "Background recording keeps saving BTC + Kalshi ticks with the screen off; ticks merge into saved windows that train grading, learning, graph events and the local model. Keep the tablet plugged in, battery Unrestricted, WiFi on. Windows sync to a device file automatically and survive updates. Retention defaults to keep all with no auto-delete; System Readiness estimates payload MB and MB/1000 windows — export a backup as it grows.",
     steps: ["Settings → Data feeds: Background recording ON", "Run full diagnostic — recorder must say running, ticks fresh", "Plug in, screen off, sleep", "Morning summary shows windows recorded + any gaps"]},
    {id: "historical", cat: "Data", title: "Historical backfill (Kalshi history)",
     body: "Settings → Historical windows downloads settled KXBTC15M windows from Kalshi's public live + historical tiers (no key): strike, settlement average, result, volume and 1-minute YES bid/ask candles, plus the Coinbase BTC price path. Rows are labeled kalshi-history everywhere. Anti-leakage: they feed DNA templates/training only, never count toward the local gate, settlement real gate, DNA live gate, AI accuracy or forecast trust, templates must close before the live window opens, and the newest 20% is an untouched holdout. Historical edge can overfit and decay — it is not proof of live edge. Context/news/order-book depth do not exist for old windows and are marked unavailable, never invented.",
     steps: ["Settings → Historical windows → Import seed pack (bundled): 35,077 settled windows already in the app, partial (no quote path), labeled kalshi-history; Delete seed history removes seed-only rows, recorded windows stay", "Pick 7/30/90 days or all available to spoon-feed candlestick quote paths that enrich seed rows", "Check the size/request estimate, tap Download / resume (cancel keeps progress)", "Tiles split tablet-recorded vs kalshi-history counts", "Export history CSV/JSON for training (split column marks train/holdout)", "Proven/live influence still needs real-time recorded proof + your toggle"]},
    {id: "local", cat: "Models", title: "Local model",
     body: "A model trained on 12 months of BTC 1-minute candles. It shows direction + end price with an uncertainty band (wide early, tight late — that is honest). It stays in shadow, with zero influence on trades, until it beats the main model and the Kalshi quote over its latest 100 graded windows.",
     steps: ["Local Model module shows direction, band, gate n/100", "Sensitivity only changes display; grading is raw", "Calibration fine-tuning starts around 50 graded windows"]},
    {id: "ai", cat: "Models", title: "AI advisor setup",
     body: "Ask AI uses your own provider key (Groq/Cerebras/OpenAI-compatible). Calls are stored as memory and graded, so the AI sees its recent calls and misses. Its blend into the forecast is capped, and the AI gate can never override edge, caps, or the kill switch.",
     steps: ["Plugins → AI Prediction API: paste endpoint + model + your key", "Tap Ask AI Now to test one call", "Check memory count + accuracy in the AI panel"]},
    {id: "kalshi", cat: "Money", title: "Kalshi API safety & real money",
     body: "Native signing keeps your key in secure device storage; it never leaves the tablet. Safety is fail-closed: importing a key resets mirror OFF + kill switch ON. Check connection is read-only — a displayed balance is the only proof keys work. Only then arm REAL MONEY deliberately, tiny caps first, watched live.",
     steps: ["Settings → Kalshi Live API → Configure, paste Key ID + private key", "Move key to secure storage", "Tap Check connection — balance must show", "Paper-test exact caps + kill switch before any mirror"]},
    {id: "proxy", cat: "Advanced", title: "Quote proxy: Supabase / Home WiFi",
     body: "Optional: route public Kalshi quotes through a free Supabase function or a home device (Termux + Tailscale Funnel) to save Cloudflare requests. Signed/live routes are never proxied. If the proxy fails, the app falls back automatically.",
     steps: ["Settings → Data feeds → Quote proxy: pick Supabase or Home", "Follow the setup steps shown there", "Tap Test — tile should say Quotes via proxy"]},
    {id: "publish", cat: "Advanced", title: "Publish online updates (Cloudflare / GitHub)",
     body: "Online update check reads update.json + the APK from your Cloudflare Worker site (GitHub Pages fallback). It only finds a new version after you publish those files — the app cannot fetch updates from chat.",
     steps: ["Upload web zip contents flat to Cloudflare (or push to GitHub Pages)", "Upload livepred-android-debug.apk + update.json beside them", "In app: Settings → App updates & files → Check for updates"]},
    {id: "devlink", cat: "Developer", title: "Dev Link: Codespaces + Claude Code",
     body: "Dev Link sends scrubbed diagnostics from the tablet to your Codespace, where Claude Code can read dev-link/LATEST.md. Claude Code is not auto-triggered — you prompt it. Diagnostics only: no remote control, no trading, no native hot-update.",
     steps: ["Codespace terminal: node tools/livepred-dev-link.mjs", "Forward port 8788, copy URL + pairing code", "App: Settings → Developer — Dev Link → Connect", "Ask Claude Code: Read dev-link/LATEST.md and latest-diagnostic.json, inspect the code, run checks, fix bugs. Never read .env or API keys."]},
    {id: "livecheck", cat: "Help", title: "Share live check link",
     body: "Share live check creates a temporary link (30 minutes) holding a scrubbed diagnostic snapshot of the tablet: readiness verdicts, recorder/windows, auto entries and blocker, open bets summary, forecast/local/AI/DNA/context/settlement status and watchdog errors. Send the link to Muse to check the tablet state. No API keys, tokens, private keys, wallet backup or settings secrets are included, and the snapshot is scrubbed again on the server. It needs the latest worker.js deployed to Cloudflare (the /api/live-check endpoint); if the app says endpoint not found, deploy worker.js or use Copy diagnostic report instead. Anyone with the link can read the snapshot until it expires or you revoke it — only share it with people you trust.",
     steps: ["Settings → Data feeds → Share live check", "Tap Share live check — link is copied", "Send the link in chat; snapshot auto-refreshes every 45s while sharing (toggle in the box)", "Tap Stop + revoke link when done, or let it expire in 30 minutes"]},
    {id: "trouble", cat: "Help", title: "Troubleshooting & bug report",
     body: "Most bugs show up in System Readiness or the Watchdog list with a plain reason. Copy diagnostic report / Copy bug report includes versions, feed state and errors with secrets scrubbed — send that with a screenshot of what you saw.",
     steps: ["Run full diagnostic, read BLOCKED items", "Check Watchdog list for the exact error + recovery", "Copy bug report and send it with a screenshot"]}
  ];
  function lpGuideSearch(q) {
    q = String(q || "").trim().toLowerCase();
    if (!q) return LP_GUIDES.slice();
    return LP_GUIDES.filter(function (g) {
      return (g.title + " " + g.cat + " " + g.body + " " + g.steps.join(" "))
        .toLowerCase().includes(q);
    });
  }
  function lpClaudePrompt(question, includeDiag) {
    return "Read dev-link/LATEST.md and dev-link/latest-diagnostic.json" +
      (includeDiag ? " (fresh diagnostic included)" : "") +
      ". Inspect the relevant Livepred code, run the allowlisted checks/tests, " +
      "and answer or fix as asked. Never read .env or any API keys, Kalshi/Groq " +
      "secrets, or private keys. Do not arm real money or place orders. " +
      "Write your answer to dev-link/response.md.\n\nQuestion: " + String(question || "");
  }
  function lpClaudeRequest(preset, cfg, question, context) {
    var msgs = [{role: "user", content: (context ? context + "\n\n" : "") + question}];
    if (preset === "anthropic") {
      return {url: cfg.endpoint || "https://api.anthropic.com/v1/messages",
        headers: {"Content-Type": "application/json", "x-api-key": cfg.key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true"},
        body: {model: cfg.model, max_tokens: 1024, messages: msgs}};
    }
    return {url: cfg.endpoint, headers: {"Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.key},
      body: {model: cfg.model, messages: msgs}};
  }
  function lpClaudeParse(preset, j) {
    if (!j) return "";
    if (preset === "anthropic")
      return (j.content || []).map(function (c) { return c.text || ""; }).join("");
    var ch = (j.choices || [])[0];
    return ch && ch.message ? ch.message.content || "" : "";
  }
  /* lp-help-pure:end */

  function esc(s) { return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;"); }
  var API_KEY = "lp_claude_api_v1", HIST_KEY = "lp_claude_hist_v1";
  var apiCfg = {preset: "anthropic", endpoint: "", model: "", key: "", enabled: false};
  try { Object.assign(apiCfg, JSON.parse(localStorage.getItem(API_KEY) || "{}")); } catch (e) {}
  ["preset","endpoint","model","key"].forEach(function (k) {
    if (typeof apiCfg[k] !== "string") apiCfg[k] = k === "preset" ? "anthropic" : "";
  });
  apiCfg.enabled = !!apiCfg.enabled;
  var hist = [];
  try { hist = JSON.parse(localStorage.getItem(HIST_KEY) || "[]"); } catch (e) {}
  function saveCfg() { try { localStorage.setItem(API_KEY, JSON.stringify(apiCfg)); } catch (e) {} }
  function saveHist() { hist = hist.slice(-50);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(hist)); } catch (e) {} }
  function contextText(includeDiag) {
    if (!includeDiag) return "";
    var parts = [];
    try { var rc = JSON.parse(localStorage.getItem("lp_readiness_cache") || "null");
      if (rc) parts.push("System readiness: " + rc.summary); } catch (e) {}
    try { if (window.__lpNative && window.__lpNative.healthReportText)
      parts.push(window.__lpNative.healthReportText()); } catch (e) {}
    var scrub = window.__lpUpdater && window.__lpUpdater.devScrub;
    return scrub ? scrub(parts.join("\n")) : parts.join("\n");
  }
  function renderHist() {
    var el = document.getElementById("lpClaudeHist");
    if (!el) return;
    el.innerHTML = hist.slice(-10).map(function (h) {
      return '<div class="tiny" style="margin:6px 0;white-space:pre-wrap"><b>' +
        esc(h.role) + ":</b> " + esc(h.text) + "</div>";
    }).join("") || '<div class="tiny">No Claude messages yet.</div>';
  }
  function claudeStatus(t) {
    var el = document.getElementById("lpClaudeStatus");
    if (el) el.textContent = t;
  }
  function askCodespace() {
    var q = document.getElementById("lpClaudeQ").value.trim();
    if (!q) return claudeStatus("Type a question first.");
    var inc = document.getElementById("lpClaudeDiag").checked;
    var upd = window.__lpUpdater;
    if (!upd || !upd.devAsk) return claudeStatus("Dev Link unavailable in this build.");
    hist.push({role: "you → Codespace", text: q}); saveHist(); renderHist();
    claudeStatus("Sending to Codespace…");
    upd.devAsk(q, inc, lpClaudePrompt(q, inc)).then(function () {
      claudeStatus("Waiting for Claude Code — prompt it in the Codespace " +
        "(or copy the prompt below). Answer appears here when it writes dev-link/response.md.");
      var tries = 0;
      var iv = setInterval(function () {
        if (document.hidden) return; // v6.3.2 perf: no poll while hidden
        tries++;
        upd.devPollResponse().then(function (r) {
          if (r && r.response) {
            clearInterval(iv);
            hist.push({role: "Claude Code", text: r.response});
            saveHist(); renderHist(); claudeStatus("Answered ✓");
          } else if (tries > 60) { clearInterval(iv);
            claudeStatus("Still waiting — check the Codespace / prompt Claude Code."); }
        }).catch(function () {});
      }, 5000);
    }).catch(function (e) {
      claudeStatus("Dev Link send failed: " + e.message + " — connect Dev Link first.");
    });
  }
  function askDirect() {
    var q = document.getElementById("lpClaudeQ").value.trim();
    if (!q) return claudeStatus("Type a question first.");
    apiCfg.preset = document.getElementById("lpClaudePreset").value;
    apiCfg.endpoint = document.getElementById("lpClaudeEndpoint").value.trim();
    apiCfg.model = document.getElementById("lpClaudeModel").value.trim();
    var k = document.getElementById("lpClaudeKey").value.trim();
    if (k) apiCfg.key = k;
    saveCfg();
    if (!apiCfg.key || !apiCfg.model)
      return claudeStatus("Enter your own API key + model first (stored on device only).");
    if (apiCfg.preset !== "anthropic" && !apiCfg.endpoint)
      return claudeStatus("Enter the OpenAI-compatible endpoint URL.");
    var inc = document.getElementById("lpClaudeDiag").checked;
    var req = lpClaudeRequest(apiCfg.preset, apiCfg, q, contextText(inc));
    hist.push({role: "you", text: q}); saveHist(); renderHist();
    claudeStatus("Asking " + apiCfg.model + "…");
    fetch(req.url, {method: "POST", headers: req.headers,
      body: JSON.stringify(req.body)})
      .then(function (r) { return r.json().catch(function () { return {}; })
        .then(function (j) { if (!r.ok) throw new Error(
          (j.error && (j.error.message || j.error)) || ("HTTP " + r.status)); return j; }); })
      .then(function (j) {
        var text = lpClaudeParse(apiCfg.preset, j) || "(empty reply)";
        hist.push({role: "Claude", text: text}); saveHist(); renderHist();
        claudeStatus("Answered ✓ (suggestions only — nothing was traded or changed)");
      }).catch(function (e) { claudeStatus("API error: " + e.message); });
  }
  function openGuide(g) {
    closeGuide();
    var ov = document.createElement("div");
    ov.id = "lpGuideOv";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:9999;" +
      "display:flex;align-items:center;justify-content:center;padding:16px";
    ov.innerHTML = '<div class="card" style="max-width:560px;width:100%;max-height:85vh;overflow:auto;padding:16px">' +
      '<div class="sec-t">' + esc(g.title) + '</div>' +
      '<div class="tiny">' + esc(g.cat) + " · bundled offline · app v" +
      esc((window.__lpBuild && window.__lpBuild.android) || "") + "</div>" +
      '<p style="white-space:pre-wrap">' + esc(g.body) + "</p>" +
      "<ol>" + g.steps.map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ol>" +
      '<div class="qol-bar" style="flex-wrap:wrap">' +
      '<button type="button" id="lpGuideCopy">Copy steps</button>' +
      '<button type="button" id="lpGuideClose">Close</button></div></div>';
    document.body.appendChild(ov);
    ov.querySelector("#lpGuideClose").onclick = closeGuide;
    ov.addEventListener("click", function (e) { if (e.target === ov) closeGuide(); });
    ov.querySelector("#lpGuideCopy").onclick = function () {
      var text = g.title + "\n" + g.steps.map(function (s, i) {
        return (i + 1) + ". " + s; }).join("\n");
      if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
      this.textContent = "Copied ✓";
    };
  }
  function closeGuide() { var ov = document.getElementById("lpGuideOv"); if (ov) ov.remove(); }
  function renderGuides(q) {
    var el = document.getElementById("lpGuideList");
    if (!el) return;
    var list = lpGuideSearch(q);
    el.innerHTML = list.length ? list.map(function (g) {
      return '<button type="button" class="btn-sec" data-guide="' + g.id +
        '" style="display:block;width:100%;text-align:left;margin:4px 0">' +
        esc(g.title) + ' <small>(' + esc(g.cat) + ")</small></button>";
    }).join("") : '<div class="tiny">No guides match — try "recorder", "kalshi", "update".</div>';
    el.querySelectorAll("[data-guide]").forEach(function (b) {
      b.onclick = function () {
        openGuide(LP_GUIDES.find(function (g) { return g.id === b.dataset.guide; }));
      };
    });
  }
  function buildUI() {
    var set = document.querySelector("#settingsCard .set");
    if (!set) return false;
    if (document.getElementById("lpHelpBox")) return true;
    var box = document.createElement("div");
    box.id = "lpHelpBox";
    box.innerHTML =
      '<div class="set-g">Help &amp; Guides</div>' +
      '<input type="search" id="lpGuideSearch" placeholder="Search guides… (recorder, kalshi, update)" style="width:min(420px,95%)">' +
      '<div id="lpGuideList" style="margin:6px 0"></div>' +
      '<div class="set-g">Claude interface</div>' +
      '<label class="srow"><span>Enable Claude panel<small>Off by default. Suggestions only — Claude can never trade, arm mirror, or change caps.</small></span>' +
      '<input type="checkbox" class="sw" id="lpClaudeOn" ' + (apiCfg.enabled ? "checked" : "") + "></label>" +
      '<div id="lpClaudeBody" style="display:' + (apiCfg.enabled ? "block" : "none") + '">' +
      '<textarea id="lpClaudeQ" rows="3" placeholder="Ask Claude about the app, a bug, or the diagnostic…" style="width:min(520px,95%)"></textarea>' +
      '<label class="srow"><span>Include scrubbed diagnostic<small>Readiness verdicts + health report, secrets scrubbed</small></span>' +
      '<input type="checkbox" class="sw" id="lpClaudeDiag" checked></label>' +
      '<div class="qol-bar" style="flex-wrap:wrap">' +
      '<button type="button" id="lpClaudeCodespace">Send to Codespace (Dev Link)</button>' +
      '<button type="button" id="lpClaudeCopyPrompt">Copy Claude Code prompt</button>' +
      '<button type="button" id="lpClaudeDirect">Ask direct API</button>' +
      '<button type="button" id="lpClaudeClear">Clear history</button></div>' +
      '<div class="tiny">Codespace mode writes the question + prompt for Claude Code; ' +
      "you still prompt Claude Code in the Codespace — the app cannot control its session. " +
      "Direct API uses your own key, stored on device only, never exported or sent in diagnostics.</div>" +
      '<label class="srow"><span>Direct API preset</span><select id="lpClaudePreset">' +
      '<option value="anthropic"' + (apiCfg.preset === "anthropic" ? " selected" : "") + ">Anthropic Messages</option>" +
      '<option value="openai"' + (apiCfg.preset === "openai" ? " selected" : "") + ">OpenAI-compatible</option></select></label>" +
      '<label class="srow"><span>Endpoint<small>Blank = Anthropic default</small></span>' +
      '<input type="url" id="lpClaudeEndpoint" value="' + esc(apiCfg.endpoint) + '" style="width:min(420px,90%)"></label>' +
      '<label class="srow"><span>Model</span>' +
      '<input type="text" id="lpClaudeModel" value="' + esc(apiCfg.model) + '" placeholder="claude-sonnet-4-5" style="width:min(260px,70%)"></label>' +
      '<label class="srow"><span>Your API key<small>On device only</small></span>' +
      '<input type="password" id="lpClaudeKey" autocomplete="off" placeholder="' +
      (apiCfg.key ? "saved — blank keeps it" : "paste your key") + '" style="width:min(260px,70%)"></label>' +
      '<div class="tiny" id="lpClaudeStatus"></div><div id="lpClaudeHist"></div></div>';
    var updBox = document.getElementById("lpUpdBox");
    if (updBox && updBox.after) updBox.after(box); else set.prepend(box);
    box.querySelector("#lpGuideSearch").oninput = function (e) { renderGuides(e.target.value); };
    box.querySelector("#lpClaudeOn").onchange = function (e) {
      apiCfg.enabled = !!e.target.checked; saveCfg();
      document.getElementById("lpClaudeBody").style.display = apiCfg.enabled ? "block" : "none";
    };
    box.querySelector("#lpClaudeCodespace").onclick = askCodespace;
    box.querySelector("#lpClaudeDirect").onclick = askDirect;
    box.querySelector("#lpClaudeClear").onclick = function () {
      hist = []; saveHist(); renderHist(); claudeStatus("History cleared."); };
    box.querySelector("#lpClaudeCopyPrompt").onclick = function () {
      var q = document.getElementById("lpClaudeQ").value.trim() || "Check the latest diagnostic and tell me what to fix first.";
      var inc = document.getElementById("lpClaudeDiag").checked;
      if (navigator.clipboard)
        navigator.clipboard.writeText(lpClaudePrompt(q, inc)).catch(function () {});
      claudeStatus("Prompt copied — paste it into Claude Code in your Codespace.");
    };
    renderGuides(""); renderHist();
    try { if (window.__lpBoot) window.__lpBoot("help section built"); } catch (e) {}
    return !!document.getElementById("lpHelpBox");
  }
  window.__lpHelpBuild = buildUI;
  function init() {
    try { buildUI(); } catch (e) {
      window.__lpHelpInitErrors = window.__lpHelpInitErrors || [];
      window.__lpHelpInitErrors.push("help buildUI: " + ((e && e.message) || e));
      try { if (window.__lpBoot) window.__lpBoot("help section", e); } catch (e2) {}
    }
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      try { if (buildUI() || tries > 40) clearInterval(iv); }
      catch (e) {
        window.__lpHelpInitErrors = window.__lpHelpInitErrors || [];
        if (!window.__lpHelpInitErrors.length)
          window.__lpHelpInitErrors.push("help buildUI: " + ((e && e.message) || e));
        if (tries > 40) clearInterval(iv);
      }
    }, 500);
  }
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", init);
  else init();
  window.__lpHelp = {guides: LP_GUIDES, search: lpGuideSearch,
    claudePrompt: lpClaudePrompt, claudeRequest: lpClaudeRequest,
    claudeParse: lpClaudeParse};
})();
