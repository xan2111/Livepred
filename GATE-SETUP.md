# Web password gate — setup

The web version can sit behind a password, checked by the Cloudflare
Worker before it serves the app files. It is **off by default**: until you
set the secret below, the site loads normally for everyone.

## Turn it on

1. Pick a password. Don't put it in code or in this repo — ever.
2. Compute its SHA-256 hash (hex). For example, in a terminal:
   `printf %s 'your-password' | sha256sum`
   (On Windows PowerShell, use `Get-FileHash` on a file containing only
   the password, or any trusted SHA-256 tool. The hash must be of the
   exact password text, no trailing newline.)
3. Cloudflare dashboard → Workers → `livepred` → Settings →
   Variables and Secrets → add a **secret** named
   `WEB_GATE_PASSWORD_HASH` with that hash as the value. Deploy/save.
4. Reload the site: you should get a black/red Livepred password screen.
   Enter the password once; a 30-day HttpOnly cookie keeps you in.
5. Share the password only with people you want in. To lock everyone out
   again (or change the password), replace or delete the secret — old
   cookies stop working immediately.

## What this protects — and what it doesn't

- **Does:** stops casual visitors, bots, and link-scrapers from loading
  the web app or downloading its JS/CSS from your site. The password
  itself never ships to the browser; only its hash lives in a Worker
  secret, and the check happens server-side.
- **Doesn't:** make client code truly hidden. Anyone with the password
  (or the Android APK, or a copy of this repo) can still read the
  JavaScript — that's true of every web app. Truly hiding the prediction
  core would require moving it server-side (Worker/PC home point) so
  browsers only receive calls, not code. That's a future architecture
  step, not a password.
- **Not gated, on purpose:** `/api/*` routes keep their existing rules
  (token-required where sensitive; Live Check links keep working),
  and `update.json` + the APK download stay reachable so the Android
  app's updater and tablet sync don't break.

## If you lock yourself out

Delete the `WEB_GATE_PASSWORD_HASH` secret in Cloudflare. The gate turns
off and the site loads normally again. No data is affected.
