# Forecast upgrade merged into current source (2026-12-22)
Files: app.js, index.html, worker.js, KALSHI_DEMO.md (worker/demo unchanged from upload).
- Next-window forecast refreshes every minute until locking 30s before window start.
- Missing window paths backfill from Coinbase 1-minute candles.
- Similar-window matching: opening path + volatility + 5/15m momentum + recency, 32 neighbors, capped kernel weights.
- Calibration shrink responds to direction + path error; extra low-confidence shrink.
- Live remainder forecast line/status, not preserved or graded.
- Settings → Data → Export forecast data JSON (no API keys).
Existing free-fire, AI path blend, and per-candle learning remain in app.js.
