// BTC 15m recorder + optional Kalshi support proxy.
// /api/kalshi/* is a read-only same-origin proxy for public Kalshi market data (browser-direct
// Kalshi calls are blocked); the app treats it as optional support and falls back to Coinbase/model.
// Recorder /api/* endpoints still need the TOKEN secret as a Bearer token.
const W = 900;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const nowS = () => Date.now() / 1000;
// Standard normal CDF (Abramowitz-Stegun 7.1.26 erf approximation).
function phi(z) {
  const s = z < 0 ? -1 : 1, x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + s * erf);
}
let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ticks (t INTEGER PRIMARY KEY, p REAL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS windows (close INTEGER PRIMARY KEY, open INTEGER, strike REAL, end REAL, up INTEGER, path TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ai_calls (close INTEGER PRIMARY KEY, at INTEGER, call TEXT, confidence INTEGER, reason TEXT, err TEXT)"),
  ]);
  try { await db.prepare("ALTER TABLE windows ADD COLUMN path TEXT").run(); } catch (e) {}
  ready = true;
}
const isOn = async (db) => (await db.prepare("SELECT v FROM meta WHERE k='rec'").first("v")) === "1";

async function record(env) {
  const db = env.DB; await init(db);
  if (!(await isOn(db))) return;
  const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/ticker", {headers: {"User-Agent": "btc15-recorder"}});
  if (!r.ok) return;
  const p = parseFloat((await r.json()).price);
  if (!(p > 0)) return;
  const now = Math.floor(Date.now() / 1000), o = Math.floor(now / W) * W;
  await db.batch([
    db.prepare("INSERT OR REPLACE INTO ticks (t,p) VALUES (?,?)").bind(now, p),
    db.prepare("DELETE FROM ticks WHERE t < ?").bind(now - 14 * 86400),
  ]);
  // Start the current window. Strike = average price around the open; skipped if recording began mid-window.
  const cur = await db.prepare("SELECT close FROM windows WHERE close=?").bind(o + W).first();
  if (!cur) {
    const a = await db.prepare("SELECT AVG(p) a FROM ticks WHERE t BETWEEN ? AND ?").bind(o - 60, o + 5).first("a");
    if (a != null || now - o <= 90) await db.prepare("INSERT OR IGNORE INTO windows (close,open,strike) VALUES (?,?,?)").bind(o + W, o, a || p).run();
  }
  // Finish windows that have closed, using the tick nearest the close.
  const { results } = await db.prepare("SELECT close, strike FROM windows WHERE end IS NULL AND close <= ?").bind(now).all();
  for (const w of results) {
    const e = await db.prepare("SELECT p FROM ticks WHERE t BETWEEN ? AND ? ORDER BY ABS(t - ?) LIMIT 1").bind(w.close - 90, w.close + 90, w.close).first("p");
    if (e != null) {
      const pr = (await db.prepare("SELECT t,p FROM ticks WHERE t BETWEEN ? AND ?").bind(w.close - W - 50, w.close + 50).all()).results, path = []; let ok = 0;
      for (let i = 0; i <= 15; i++) { const t = w.close - W + i * 60; let b = null, bd = 46; for (const r of pr) { const d = Math.abs(r.t - t); if (d < bd) { bd = d; b = r.p; } } path.push(b); if (b != null) ok++; }
      await db.prepare("UPDATE windows SET end=?, up=?, path=? WHERE close=?").bind(e, e >= w.strike ? 1 : 0, ok >= 12 ? JSON.stringify(path) : null, w.close).run();
    }
  }
}

async function kalshiProxy(req, u) {
  if (req.method !== "GET") return new Response("Method not allowed", {status: 405});
  const rest = u.pathname.slice("/api/kalshi".length);
  let upstream = null;
  if (rest === "/markets") {
    const series = u.searchParams.get("series_ticker") || "KXBTC15M";
    const status = u.searchParams.get("status") || "open";
    const limit = Math.min(10, Math.max(1, parseInt(u.searchParams.get("limit") || "10", 10) || 10));
    if (series !== "KXBTC15M" || !["open", "closed", "settled"].includes(status)) return new Response("Bad request", {status: 400});
    upstream = "https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=" + encodeURIComponent(series) + "&status=" + encodeURIComponent(status) + "&limit=" + limit;
  } else {
    const m = rest.match(/^\/markets\/(KXBTC15M-[A-Za-z0-9-]+)$/);
    if (!m) return new Response("Not found", {status: 404});
    upstream = "https://external-api.kalshi.com/trade-api/v2/markets/" + encodeURIComponent(m[1]);
  }
  const r = await fetch(upstream, {headers: {"Accept": "application/json", "User-Agent": "btc15-paper-trader"}});
  const body = await r.text();
  return new Response(body, {status: r.status, headers: {"Content-Type": "application/json", "Cache-Control": "public, max-age=2"}});
}

// ---------- Worker-side AI loop ----------
// Runs from the cron trigger so predictions continue with the tab closed. Configuration
// (endpoint/model/key) is stored server-side in D1 under meta keys ai_*; the client writes
// them via POST /api/ai-config. Delegates to the same runAiCall used by /api/ai-call.
const aiGet = async (db, k) => (await db.prepare("SELECT v FROM meta WHERE k=?").bind(k).first("v"));
const aiSet = (db, k, v) => db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)").bind(k, v == null ? "" : String(v)).run();

function buildAiPromptFromSnapshot(snap) {
  return "You are a quantitative BTC 15-minute binary contract analyst. Return ONLY valid JSON with keys: \"call\" (\"UP\", \"DOWN\", or \"WAIT\"), \"confidence\" (integer 0-100), \"reason\" (max 25 words), and optionally \"path\" (array of exactly 15 numbers = cumulative percent change from the live price to each successive 1-minute close of the next 15-minute window; use small realistic BTC moves, typically within ±0.8%). Prefer including path when you have a directional view. Snapshot: " + JSON.stringify(snap);
}

async function marketSnapshot(db) {
  const t = await db.prepare("SELECT t,p FROM ticks ORDER BY t DESC LIMIT 1").first();
  if (!t || !(t.p > 0)) return null;
  const now = Math.floor(nowS());
  if (now - t.t > 120) return null; // stale tick: do not call the model on dead data
  const o = Math.floor(t.t / W) * W, close = o + W;
  const w = await db.prepare("SELECT strike FROM windows WHERE close=?").bind(close).first("strike");
  const strike = w && w.strike > 0 ? w.strike : null;
  const hist = (await db.prepare("SELECT p FROM ticks WHERE t BETWEEN ? AND ? ORDER BY t ASC").bind(now - 900, now).all()).results || [];
  let first = null, hi = t.p, lo = t.p;
  for (const r of hist) { if (!(r.p > 0)) continue; if (first == null) first = r.p; if (r.p > hi) hi = r.p; if (r.p < lo) lo = r.p; }
  return {
    asset: "BTC-USD",
    windowCloseInSec: Math.max(0, close - now),
    livePrice: +t.p.toFixed(2),
    strikePrice: strike != null ? +strike.toFixed(2) : null,
    deltaFromStrike: strike != null ? +(t.p - strike).toFixed(2) : null,
    moveLast15Min: first != null ? +(t.p - first).toFixed(2) : null,
    rangeLast15Min: +(hi - lo).toFixed(2),
    tickCount15Min: hist.length,
    source: "worker-cron"
  };
}

function parseAiPathWorker(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const raw = parsed.path || parsed.pathPct || parsed.returns;
  if (!Array.isArray(raw) || raw.length < 10) return null;
  const nums = raw.slice(0, 15).map((v) => {
    const n = typeof v === "number" ? v : parseFloat(v);
    return Number.isFinite(n) ? Math.max(-3, Math.min(3, n)) : null;
  });
  if (nums.filter((v) => v != null).length < 10) return null;
  for (let i = 0; i < 15; i++) if (nums[i] == null) nums[i] = i ? nums[i - 1] : 0;
  while (nums.length < 15) nums.push(nums[nums.length - 1] || 0);
  return nums;
}

async function runAiCall(env, endpoint, model, apiKey, messages) {
  const headers = {"Content-Type": "application/json"};
  if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
  const res = await fetch(endpoint, {method: "POST", headers, body: JSON.stringify({model, temperature: 0.2, messages})});
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  const m = raw.match(/\{[\s\S]*\}/);
  const parsed = m ? JSON.parse(m[0]) : null;
  if (!parsed) throw new Error("Model did not return JSON");
  const call = ["UP", "DOWN", "WAIT"].includes(String(parsed.call || "").toUpperCase()) ? String(parsed.call).toUpperCase() : "WAIT";
  const path = parseAiPathWorker(parsed);
  const out = {call, confidence: clamp(parseInt(parsed.confidence, 10) || 50, 0, 100), reason: String(parsed.reason || "").slice(0, 250)};
  if (path) out.path = path;
  return out;
}

const AI_WINDOW_MIN_SEC = 420; // stop asking a new question inside the last 7 minutes of a window

async function aiLoop(env) {
  const db = env.DB; await init(db);
  if ((await aiGet(db, "ai_on")) !== "1") return;
  const endpoint = await aiGet(db, "ai_endpoint");
  if (!endpoint) return;
  const now = Math.floor(nowS()), o = Math.floor(now / W) * W, close = o + W;
  const left = close - now;
  if (left < AI_WINDOW_MIN_SEC) return; // too close to settlement for the call to be actionable
  const cur = await db.prepare("SELECT close FROM ai_calls WHERE close=?").bind(close).first();
  if (cur) return; // one prediction per 15-minute window
  const snap = await marketSnapshot(db);
  if (!snap) return; // no fresh price yet in this window
  try {
    const r = await runAiCall(env, endpoint, (await aiGet(db, "ai_model")) || "gpt-4o-mini", (await aiGet(db, "ai_key")) || "",
      [{role: "system", content: "You analyze short-term BTC binary prediction markets. Respond strictly in JSON."},
       {role: "user", content: buildAiPromptFromSnapshot(snap)}]);
    await db.prepare("INSERT OR REPLACE INTO ai_calls (close, at, call, confidence, reason, err) VALUES (?,?,?,?,?,NULL)")
      .bind(close, now, r.call, r.confidence, r.reason).run();
  } catch (e) {
    const msg = e && e.message ? e.message : "AI call failed";
    await db.prepare("INSERT OR REPLACE INTO ai_calls (close, at, call, confidence, reason, err) VALUES (?,?,?,?,?,?)")
      .bind(close, now, "WAIT", 50, "Worker AI polling failed", msg.slice(0, 200)).run();
  }
}

export default {
  scheduled(event, env, ctx) { ctx.waitUntil(record(env)); ctx.waitUntil(aiLoop(env)); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/api/")) return new Response("Not found", {status: 404});
    if (u.pathname.startsWith("/api/kalshi/")) return kalshiProxy(req, u);
    if (!env.TOKEN || req.headers.get("Authorization") !== "Bearer " + env.TOKEN) return new Response("Unauthorized", {status: 401});
    const db = env.DB; await init(db);
    const j = (o) => new Response(JSON.stringify(o), {headers: {"Content-Type": "application/json"}});
    if (u.pathname === "/api/status") {
      const n = await db.prepare("SELECT COUNT(*) n FROM windows WHERE end IS NOT NULL").first("n");
      const last = await db.prepare("SELECT MAX(t) t FROM ticks").first("t");
      return j({on: await isOn(db), windows: n, lastTick: last});
    }
    if (u.pathname === "/api/recording" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      await db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('rec',?)").bind(b.on ? "1" : "0").run();
      return j({on: !!b.on});
    }
    if (u.pathname === "/api/ai-config" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      await aiSet(db, "ai_endpoint", b.endpoint);
      await aiSet(db, "ai_model", b.model);
      await aiSet(db, "ai_key", b.apiKey);
      await aiSet(db, "ai_on", b.on ? "1" : "0");
      return j({ok: true});
    }
    if (u.pathname === "/api/ai-call" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const endpoint = b.endpoint || "";
      const model = b.model || "gpt-4o-mini";
      const apiKey = b.apiKey || "";
      const messages = b.messages || [];
      if (!endpoint) return j({err: "No endpoint configured"});
      try {
        const headers = {"Content-Type": "application/json"};
        if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            temperature: 0.2,
            messages
          })
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
        const match = raw.match(/\{[\s\S]*\}/);
        const parsed = match ? JSON.parse(match[0]) : null;
        if (!parsed) throw new Error("Model did not return JSON");
        const call = ["UP", "DOWN", "WAIT"].includes(String(parsed.call || "").toUpperCase()) ? String(parsed.call).toUpperCase() : "WAIT";
        const path = parseAiPathWorker(parsed);
        const out = {call, confidence: clamp(parseInt(parsed.confidence, 10) || 50, 0, 100), reason: String(parsed.reason || "").slice(0, 250), at: nowS()};
        if (path) out.path = path;
        return j(out);
      } catch (e) {
        const msg = e && e.message ? e.message : "Request failed";
        return j({err: /Failed to fetch|NetworkError|CORS/i.test(msg) ? "Network or CORS blocked. Use local Ollama/LM Studio or an HTTPS proxy." : msg});
      }
    }
    if (u.pathname === "/api/ticks") {
      const since = +u.searchParams.get("since") || 0;
      const { results } = await db.prepare("SELECT t,p FROM ticks WHERE t > ? ORDER BY t LIMIT 2000").bind(since).all();
      return j(results);
    }
    if (u.pathname === "/api/windows") {
      const since = +u.searchParams.get("since") || 0;
      const { results } = await db.prepare("SELECT close,open,strike,end,up,path FROM windows WHERE end IS NOT NULL AND close > ? ORDER BY close LIMIT 2000").bind(since).all();
      return j(results);
    }
    return new Response("Not found", {status: 404});
  },
};
