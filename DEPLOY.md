# Deploy Livepred update
Upload/replace ALL files in this folder to Cloudflare (not just app.js):
index.html, app.js, styles.css, worker.js, sw.js, manifest.webmanifest, icons, wrangler.jsonc, .assetsignore
Then hard-refresh / reopen the PWA. Build stamp: web v78, app.js?v=20261224c, service worker cache livepred-shell-v78, Android v4.2/versionCode 33 (update.json is the source of truth).
Verify: chart buttons include 3/6/12/24/48 hours; Settings includes Background trader.
Worker needs D1 binding DB, TOKEN secret, cron * * * * * for recorder/background/AI loops.
Worker name must be "livepred" to match https://livepred.gokublueslayerio.workers.dev/ (wrangler.jsonc updated).
GitHub route: connect repo to Cloudflare Workers Builds, deploy command: npx wrangler deploy

v78 note: worker.js changed (kdemo route removed/410, cap trim, bg-trader expiry/strike) — redeploy worker.js, keep D1/secrets/cron.
