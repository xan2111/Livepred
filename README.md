# Livepred

![Livepred](icon-512.png)

**Live Predator.** A caller bot for Kalshi's 15-minute BTC windows.

Free. Paper first. No hype — every call grades itself.

## Use it

- Web: open the Livepred site and paper trade. Nothing to install.
- Android: install the APK over the previous version (don't uninstall —
  your data stays).

## Run your own copy

Deploy this folder flat to a Cloudflare Worker named `livepred`
(`wrangler.jsonc` included, D1 binding `DB`). Set the `TOKEN` secret for
app access. Optional web password gate: see `GATE-SETUP.md`.

## License

Free for personal use. No resale, no rebranding, attribution required.
Not financial advice. See [LICENSE](LICENSE).

© 2026 Livepred
