// BTC 15m recorder + optional Kalshi support proxy.
// /api/kalshi/* is a read-only same-origin proxy for public Kalshi market data (browser-direct
// Kalshi calls are blocked); the app treats it as optional support and falls back to Coinbase/model.
// Recorder /api/* endpoints still need the TOKEN secret as a Bearer token.
const W = 900;
let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ticks (t INTEGER PRIMARY KEY, p REAL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS windows (close INTEGER PRIMARY KEY, open INTEGER, strike REAL, end REAL, up INTEGER, path TEXT)"),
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

export default {
  scheduled(event, env, ctx) { ctx.waitUntil(record(env)); },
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
