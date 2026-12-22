# Kalshi DEMO connector (demo money only)

Orders go from your worker to Kalshi's DEMO address only. The worker has no code path that sends orders anywhere else.

## Setup
1. Create demo API credentials (see docs.kalshi.com, "Demo Environment" and "API Keys"). Demo and production keys are separate.
2. If your private key says `BEGIN RSA PRIVATE KEY`, convert it first:
   `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key8.pem`
3. Store both as Cloudflare secrets (never in the repo):
   `npx wrangler secret put KALSHI_KEY_ID`
   `npx wrangler secret put KALSHI_PRIVATE_KEY`
   (the existing `TOKEN` secret is reused for auth)
4. Deploy, open Settings, find "Kalshi DEMO", tap "Check connection".
5. Turn on "Mirror my bets to the Kalshi demo account".

## Limits (enforced on the worker, defaults)
- Only KXBTC15M markets
- Max 10 contracts per order (KALSHI_MAX_COUNT)
- Max 3 orders per market (KALSHI_MAX_ORDERS_PER_MARKET)
- Max $50 spent per day (KALSHI_MAX_DAILY_SPEND)
- Kill switch in Settings blocks every order

Override limits with Worker variables of the same names.

## Notes
- Orders try the classic /portfolio/orders endpoint first and fall back to /portfolio/events/orders if Kalshi has retired it. The DOWN mapping for the newer endpoint is unverified, so check the first few demo fills.
- Demo markets may not mirror live KXBTC15M tickers. If orders are rejected, use the app's error toast and the worker's recent orders list.
