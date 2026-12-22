# Kalshi DEMO connector (demo money only)

Livepred mirrors paper bets to Kalshi's DEMO environment only. The worker order path is hard-coded to the demo host; there is no production order path.

## Safety defaults
- Mirror toggle is OFF by default and asks for confirmation before turning on.
- Kill switch starts ON for new installs. Turn it off in Settings only when you are ready for demo orders.
- Default caps: max 5 contracts/order, max 2 orders/market, max $25/day. Worker variables can raise them only within hard ceilings (25 / 5 / $100).
- Duplicate paper-bet refs are not re-sent.
- Only KXBTC15M markets, limit buys only.

## Setup
1. Create demo API credentials (docs.kalshi.com, Demo Environment + API Keys). Demo and production keys are separate.
2. If your private key says `BEGIN RSA PRIVATE KEY`, convert it: `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key8.pem`
3. Store as Cloudflare secrets (never in repo): `KALSHI_KEY_ID`, `KALSHI_PRIVATE_KEY` (existing `TOKEN` secret is reused for auth).
4. Deploy, open Settings → Kalshi DEMO, tap Check connection, turn kill switch off, then enable mirror.

## Notes
- Orders try classic /portfolio/orders first, then /portfolio/events/orders fallback.
- Demo markets may not mirror live KXBTC15M tickers; check first fills and the worker order log.
