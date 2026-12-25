# Livepred Split Architecture — v6.0 / web v93 (2026-12-24)

User decision: split web and app. Web is **independent** (not a tablet
viewer — tablet is temporary, PC is the future home point). Same brain,
different bodies.

## Shared prediction core (identical in both, parity-tested)
`app.js` + `local-model.js` + `local-model-data.js` + `learning.js` +
`split.js` (runtime gates only): preserved/dynamic forecast, local model,
DNA matcher + Window Builder, confluence/symbiosis, Auto paper trader +
threshold presets, realistic fills, grading, AI memory, saved windows.
`split.js` never changes a prediction input; it only gates features and
performance detail. Parity spot-check (`hidden_files/test-v93-split.js`):
app `lpDnaMatch` vs worker DNA match on 300 synthetic templates —
identical predUp, endBps, scanned count, top-25 closes/stability,
anti-leakage (templates close before live window opens) both sides.

## Web-lite (independent, light)
Removed at file level from the web zip: `native-bridge.js` (native
recorder/signing), `updater.js` (APK updater). Gated off by
`LP_SPLIT.features`: backdrop media, background trader, cloud-recorder sync UI, native recorder/signing.
None of these feed forecast/DNA/Auto inputs — predictions unaffected
(proof: core list identical both runtimes + parity test + boot harness
with native scripts absent). Web keeps its own saved windows, AI key,
paper wallet, Kalshi quotes via Worker/direct public data. Render scale
default: **Sharp**.

## App (full, optimized to run as an app)
Everything web has plus native recorder, Keystore Kalshi signing, APK
updater, media, Live Check. Optimizations:
- **Worker DNA precompute**: identical scoring in a Blob worker,
  stale-while-revalidate cache; synchronous path remains parity fallback,
  worker failure/timeout can never change a call.
- **Render scale** (user idea): canvas internal resolution scaled, CSS
  upscales. Setting Performance/Balanced/Sharp (+Auto = Balanced app /
  Sharp web). DPR caps 1 / 1.5 / 2. Balanced = 72% of sharp pixels,
  Performance = 42%. FPS-adaptive: scale drops a step under 26fps, two
  under 18fps — **before** label/feature shedding (labels shed <20/<14).
- Frame-budget scheduler, cheap collapsed ticks, refresh tiers,
  viewport chart loading, decimation (v5.4–v5.6, unchanged).

## Future PC home point
When the PC is up: it becomes recorder/trainer/home point; app and web
sync windows/AI/journal to it (existing sync merge, keys never sync).
Neither build depends on the tablet. Staged next: extract core into a
shared module file, native chart surface, worker for pattern/context
scans.

Media plugins (SoundCloud/Spotify/YouTube) removed entirely from both
builds in v6.0 (user decision; old settings media keys ignored on import).

Render-scale refinement: DOM/UI text always native resolution, never
scaled. Chart is two-layer — main canvas (dynamic price line + labels)
sharp at min(deviceDPR,2); static layer (background/bands/candles) at
render-scale resolution, upscaled on blit. Static layer is the expensive
full redraw; dynamic overlay is cheap, so sharpness where eyes look,
savings where pixels are.

## Safety
Unchanged: mirror OFF + kill switch fail-closed, caps, shadow gates
(local/DNA/builder), paper-only Probe/Force Fire. Split adds no new
real-money path; web-lite has no signing code at all.
