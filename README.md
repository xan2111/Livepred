# Livepred — BTC 15m Paper Trader

Paper UP/DOWN trading for Kalshi's 15-minute BTC markets, with an optional
real-money Kalshi LIVE mirror (off by default, kill switch on, admin PIN).

## Run / deploy
- Cloudflare Workers: deploy this folder flat (index.html, app.js, qol.js,
  styles.css, qol.css, sw.js, manifest, icons, worker.js, wrangler.jsonc).
  Worker name `livepred`, D1 binding `DB`, cron `* * * * *`.
- Secrets (Cloudflare → Worker → Settings → Variables and Secrets):
  `TOKEN` (app access token), optionally `KALSHI_KEY_ID` +
  `KALSHI_PRIVATE_KEY` (preferred over pasting keys in the app).
- GitHub Pages copy works for paper/quotes only — no Worker, so no Kalshi
  account API, recorder, background trader, or SoundCloud resolver.

## Data & exports
- Coinbase = primary BTC price; Kalshi = supporting strike/quotes/settlement
  (optional, Settings → Data feeds).
- Plugins → Saved Windows: export JSON/CSV, import JSON/CSV (merge by close time), sync recorder windows; export of every recorded window
  (strike, end, outcome, minute path). Settings → Data also exports window
  history and forecast data. Exports never include keys/tokens.

## Plugins
- AI Prediction API (OpenAI-compatible), webhook, media embeds
  (SoundCloud/Spotify/YouTube — Load/Open/Copy/Clear; SoundCloud playlist
  links resolve through the Worker's `/api/oembed` proxy).
- Background paper trader (Worker cron + D1), recorder, feed diagnostics.

## Request budget (optimized 2026-12-22)
- Kalshi quotes: 15s poll (5s in last 2 min), paused when tab hidden,
  10s Worker/edge cache. Candles 60s, history only when coverage is short.
- Cron dedupes recording; tick cleanup hourly. SW cache-first for
  versioned assets. Roughly 70-85% fewer Cloudflare requests than v3.

## Safety
- PAPER is default. REAL MONEY toggle requires admin PIN + confirmation +
  working key (balance must show on Check connection). Saving/clearing
  credentials or a Kalshi auth rejection forces mirror OFF + kill switch ON.
- Caps default 5 contracts/order, 2/market, $25/day (ceilings 25/5/$100);
  use 1/1/$2 on small balances. Not financial advice.

---
BTC 15m Paper Trader — upgraded build

Files
- index.html: app shell
- app.js: application logic
- styles.css: styles

Keep all three files in the same folder. The HTML expects the exact names app.js and styles.css.
For best results, serve this folder from a local HTTPS/static host rather than opening index.html as a file. The app uses Coinbase and Kalshi public endpoints, browser storage, and IndexedDB.

What changed
- Added a historical-window bootstrap forecaster that creates a full synthetic 15-candle (15-minute) next-window path from saved window paths.
- Draws model-generated OHLC candles separately from live BTC price, with sample count and a confidence estimate.
- Scores completed forecast windows against observed candle-path samples and tracks recent directional accuracy and mean path error.
- Added a plain-English Trade Coach card.
- Increased untouched default Auto Trader opportunity settings (6 max/window, 12-second cooldown, no mandatory dip), while retaining the model edge check, signal check, existing guardrails, and an 8% per-window open auto-exposure cap.
- Auto entries fail closed when the Coinbase WebSocket feed is stale/offline.
- CSV export quotes fields and neutralizes spreadsheet formula injection.
- JSON backup import validates wallet structure and values before applying; JSON backup export omits local webhook URL/enablement.
- Webhook URLs must use HTTPS.

Important limitations
- This remains a browser-based paper-trading app. Auto trading runs only while the page is open; this update does not create a backend worker or guarantee background execution.
- The prediction engine is a transparent historical bootstrap/heuristic, not a trained neural network. Its confidence is a model heuristic, not a calibrated probability. Accuracy is only meaningful after enough genuinely unseen completed windows have been scored.
- It does not place real Kalshi orders or guarantee profitable predictions. Keep paper mode on while evaluating it.
- Prediction requires at least 8 saved windows containing usable price paths; more history generally gives a better sample, not guaranteed better accuracy.

Update: AI path blend into forecast
- AI Prediction API responses may now include an optional `path` array (15 cumulative % moves from live price to each 1-minute close).
- When **Blend AI into candle forecast** is enabled (Plugins → AI Prediction API, default on), that path is blended into the historical-window bootstrap curve (weight scales with AI confidence, capped so bootstrap is never fully replaced).
- If the model only returns UP/DOWN, a mild directional tilt is applied instead of a full path blend.
- A successful AI call rebuilds the next-window forecast immediately so the blend shows on the chart and in the forecaster card (method string notes “AI path blend” or “AI direction tilt”).
- Candle accuracy scoring and per-candle learning still run on the final blended path.

Update: Review Fixes & AI Prediction API
- Unified chart presets (classic, neon, minimal, ocean, ember) and removed full-page reload when applying a preset.
- Added user-visible toast warnings when localStorage quota/writes fail.
- Tightened Auto Trader per-window exposure cap on small balances (no $5 floor override above 8%).
- Wired the local Auth modal buttons so there are no dead controls.
- Added a built-in OpenAI-compatible AI Prediction API connector (Plugins -> AI Prediction API) plus an AI Prediction Advisor card in the Live Trade side panel.
  - Supports OpenAI, OpenRouter, or local Ollama/LM Studio (http://localhost or https:// required).
  - API keys stay strictly in browser localStorage and are excluded from JSON backup exports.

Review pass
- Auto AI polling is capped at one attempt per 15-minute window and no more than once per 60 seconds, so a flaky model cannot spam requests.
- AI setup now calls out browser CORS limits and points to local Ollama/LM Studio or a small HTTPS proxy.
- Trade Coach adds strike distance, time left, and the strongest active pattern to its one-line read.
- Added a Settings toggle for the model-generated predicted-candle overlay, with the chart legend following it.
- Trade Coach and AI Prediction Advisor cards start collapsed on narrow screens unless you have already chosen otherwise.
- JSON backups now strip the AI endpoint URL as well as the API key.
- Added tests/smoke.mjs covering askC and buildWindowPrediction. Run it with: node tests/smoke.mjs

Update: Kalshi optional support feed
- Settings -> Data feeds -> Kalshi support feed: Optional support (default), Required for buys, or Off. The same setting is mirrored in Plugins.
- Optional mode uses Kalshi strikes/quotes/settlement when reachable, but Coinbase/model keeps chart, panels, manual paper buys, and auto trader running if Kalshi is offline. Quotes are labelled model estimates in that state.
- Required mode disables buys and pauses auto entries until a fresh Kalshi quote arrives; analysis panels still render.
- Off mode does not fetch Kalshi at all.
- Hosted builds fetch Kalshi through the same-origin Worker proxy at /api/kalshi/* because browser-direct Kalshi calls are blocked. Recorder endpoints remain token-protected.
- PWA manifest/service worker are wired up; .assetsignore keeps worker/config/readme out of public static assets.

Update: diagnostics, preserved forecast calibration, backdrop layering
- Plugins -> Feed Diagnostics shows Coinbase websocket state, ticker age, closed 1-minute candle count vs the 60 patterns need, last candle fetch error, trade-print (match) count, Kalshi support mode/state, forecast memory, auto state, backdrop state, and recent swallowed panel errors. Retry button refetches candles/feeds.
- Pattern Recognizer/Scoreboard, Whale Watch, and Teller now say exactly what they are waiting for instead of generic Loading/Waiting. Kalshi remains optional support by default and does not gate analysis panels in Optional/Off mode.
- Auto Trader toggle, card status, Plugins module toggle, and Home status strip now sync from the same ST.auto state.
- Forecasts are preserved in localStorage through their window and afterwards (Settings -> Keep forecast on current window). If the app opens mid-window with enough saved windows, a clearly labelled live remainder forecast is preserved and graded separately. Preserved pre-window forecasts are graded against the actual minute path (ticks, or Coinbase candles if the app was closed), and recent graded direction accuracy/path error/end bias feed back into the next forecast as shrink + bias correction + confidence adjustment.
- Backdrop image/GIF layer is forced behind the whole shell (z-index -1, shell z-index 1), so Home/Journal/Plugins/Account GUI no longer disappears under the backdrop. Backdrop sources are limited to data:image or https URLs.


## Bug report export

Plugins → Feed Diagnostics includes **Export bug report** and **Copy bug report**. The report is plain text for sharing/debugging and includes feed state, candle/match counts, Kalshi mode/freshness, panel status text, forecast memory, auto state, backdrop set/not-set, and recent swallowed errors. It intentionally excludes API keys, recorder tokens, webhook URLs, and backdrop URLs/data.

## Livepred polish pass (2026-12-22)
- Rebranded to Livepred with new pulse/forecast icons (192, 512, maskable real PNGs).
- Candle accuracy now shows the latest graded forecast (current window labelled pending), not the ungraded current window.
- Wrong-candle threshold setting now actually controls tolerance.
- Forecast uses saved sigma, strike distance, source quality, string/null-first paths, saved model snapshots (snap calibration), and keeps 128 preserved forecasts.
- Recorder sync upserts and waits for IndexedDB completion before advancing its watermark.
- AI auto-poll toggle is honored; worker AI endpoint is HTTPS/public-host validated with timeout and message caps; AI path is stored and latest call is readable.
- Kalshi LIVE API: real-money production API, configure like AI API (Plugins/Settings), mirror off by default with confirmation, kill switch starts ON, default caps 5 contracts/order, 2 orders/market, $25/day, duplicate refs are not re-sent. Safest key storage is Cloudflare Worker secrets.
- PWA service worker install is resilient per-file and only caches OK responses; .assetsignore keeps worker/config/docs out of static assets.
- UI polish: Livepred header/logo, safe-area top bar, 44px buttons, modal scrolling, mobile 16px inputs, focus/reduced-motion fixes.

## Trade limits toggles + Coinbase-inspired GUI (2026-12-22)
- Settings → Auto trader → Trade cooldown master toggle (auto-entry cooldown + loss-streak cooldown).
- Settings → Risk guardrails → Active trade limit master toggle (max open positions cap).
- Both default ON to preserve existing behavior; turning one off ignores its limit without erasing the numeric setting.
- GUI refined toward Coinbase: clean rounded cards, blue primary/pill controls, calmer hierarchy, blurred top/bottom bars, tabular price numerals.

## Background paper trader (2026-12-22)
- Settings → Background trader: Worker cron checks every minute while the app is closed.
- Paper-only D1 wallet/trades (`bg_trades`), separate from browser wallet.
- Syncs current auto settings: mode (signal/free), stake/% , min edge/win chance, max/window, active limit toggle, trade cooldown toggle, daily loss, loss-streak cooldown.
- Uses actual Coinbase ticks recorded by Worker + Kalshi support quotes/strike when available; model probability from recorded-window volatility.
- Turn browser Auto Trader off when background is on to avoid double trading.
- Requires deployed worker.js + D1 binding + TOKEN secret + cron trigger (`* * * * *` in wrangler.jsonc). Check status/reset in Settings.
- Resume sync: returning to the tab/app (visibility/pageshow/online/focus) reconnects Coinbase, polls price, refreshes Kalshi, reloads candles, backfills missing window paths, settles/grades, and syncs cloud-recorded windows when a token is set.
- Chart history: Coinbase 1-minute candles fetched in 300-candle chunks to cover 24 hours (single call only returns ~5h); range buttons add 6 hours / 24 hours.
- Chart also stitches recorded/saved window minute paths (and end prices for pathless windows) into older ranges, so graph history follows saved windows, not only candle fetch.
- Saved-window upgrades: pattern backtest stitches saved-window minute paths with candles (up to 1,200 minutes); AI prompt includes saved-window stats (prior, after-UP/DOWN, volatility, forecast/snapshot accuracy); pathless older windows backfill from Coinbase minute candles in throttled batches of 10.
- Grader repair: pathOf uses saved-window path first, then ticks, then candles; graded forecasts missing candleErrs are regraded; dedupe never erases graded res; wrong candles stored in compact ledger (btc15_wrong_candles_v1) and restored; savePH compacts and retries smaller on quota instead of silently stale. Wrong-candle readout shows latest graded. Chart adds 3/12/48h, candle history 48h. Cache-bust v=20261222c, SW v6, DEPLOY.md added.
