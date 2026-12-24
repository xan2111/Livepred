# Kalshi mirror — REAL money only (no demo route)

As of v78 / Android v4.2 there is **no demo order path**. The old
`/api/kdemo/*` worker route pointed at the same production code as
`/api/klive/*`; it now returns HTTP 410 and places nothing.

- `/api/klive/*` (Worker) and the native Android plugin both talk to
  Kalshi **production** (`external-api.kalshi.com`). Orders spend real money.
- Mirror toggle (`kDemo` setting, legacy name) is OFF by default, asks for
  confirmation before turning on, and imports can never enable it.
- Kill switch starts ON for new installs and after any key/config change.
  Turn it off only after Check connection shows your real balance.
- Default caps: max 5 contracts/order (orders over cap are trimmed to the
  cap and the paper bet is corrected), max 2 orders/market, max $25/day.
  Hard ceilings 25 / 5 / $100. Saving with an empty cap keeps the old cap.
- SIMULATED (stale/model quote), paper-only, and always-paper bets never mirror.
- Rejected orders clear the bet's live flag; partial fills correct the
  paper contract count/cost with a refund of the difference.
- Duplicate paper-bet refs are not re-sent. Only KXBTC15M, limit buys only.

## Setup (real money — read KALSHI_LIVE.md first)
1. Create production API credentials at kalshi.com.
2. Store as Cloudflare secrets (never in repo): `KALSHI_KEY_ID`,
   `KALSHI_PRIVATE_KEY`, or import into the Android app's secure storage.
3. Deploy worker.js (v78+ required for the kdemo 410 + cap trim), open
   Settings → Kalshi Live API, tap Check connection, verify balance,
   then deliberately arm REAL MONEY.
