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
