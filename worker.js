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
let ready = false, initPromise = null;
async function init(db) {
  if (ready) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ticks (t INTEGER PRIMARY KEY, p REAL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS windows (close INTEGER PRIMARY KEY, open INTEGER, strike REAL, end REAL, up INTEGER, path TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ai_calls (close INTEGER PRIMARY KEY, at INTEGER, call TEXT, confidence INTEGER, reason TEXT, err TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS bg_trades (id TEXT PRIMARY KEY, t INTEGER, close INTEGER, ticker TEXT, side TEXT, n INTEGER, price INTEGER, cost REAL, fee REAL, status TEXT, pnl REAL, reason TEXT)"),
  ]);
  try { await db.prepare("ALTER TABLE windows ADD COLUMN path TEXT").run(); } catch (e) {}
  try { await db.prepare("ALTER TABLE ai_calls ADD COLUMN path TEXT").run(); } catch (e) {}
  try { await db.prepare("ALTER TABLE bg_trades ADD COLUMN strike REAL").run(); } catch (e) {}
  for (const col of ["quote_up REAL", "settle_avg REAL", "flags TEXT"]) { try { await db.prepare("ALTER TABLE windows ADD COLUMN " + col).run(); } catch (e) {} }
  ready = true;
  })();
  try { await initPromise; } finally { initPromise = null; }
}
const isOn = async (db) => (await db.prepare("SELECT v FROM meta WHERE k='rec'").first("v")) === "1";

async function record(env, force) {
  const db = env.DB; await init(db);
  if (!force && !(await isOn(db))) return false;
  const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/ticker", {headers: {"User-Agent": "btc15-recorder"}});
  if (!r.ok) return;
  const p = parseFloat((await r.json()).price);
  if (!(p > 0)) return;
  const now = Math.floor(Date.now() / 1000), o = Math.floor(now / W) * W;
  await db.batch([
    db.prepare("INSERT OR REPLACE INTO ticks (t,p) VALUES (?,?)").bind(now, p),
    (Math.floor(now/60)%60===0 ? db.prepare("DELETE FROM ticks WHERE t < ?").bind(now - 14 * 86400) : db.prepare("SELECT 1")),
  ]);
  // Start the current window. Strike = average price around the open; skipped if recording began mid-window.
  const cur = await db.prepare("SELECT close FROM windows WHERE close=?").bind(o + W).first();
  if (!cur) {
    const a = await db.prepare("SELECT AVG(p) a FROM ticks WHERE t BETWEEN ? AND ?").bind(o - 60, o + 5).first("a");
    if (a != null || now - o <= 90) await db.prepare("INSERT OR IGNORE INTO windows (close,open,strike) VALUES (?,?,?)").bind(o + W, o, a || p).run();
  }
  // Capture the real Kalshi UP ask around minute 5 (typical entry) for honest backtests.
  if (now - o >= 240 && now - o <= 420) {
    try {
      const cur2 = await db.prepare("SELECT quote_up FROM windows WHERE close=?").bind(o + W).first();
      if (cur2 && cur2.quote_up == null) {
        const kr = await fetch("https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=10&min_close_ts=" + (now - 60) + "&max_close_ts=" + (now + 1800), {headers: {"Accept": "application/json", "User-Agent": "btc15-recorder"}});
        if (kr.ok) { const km = ((await kr.json()).markets || []).find((m) => Math.abs(Date.parse(m.close_time) / 1000 - (o + W)) < 5 && !["closed","settled","finalized","initialized"].includes(m.status));
          const qa = km && parseFloat(km.yes_ask_dollars);
          if (qa > 0 && qa < 1) await db.prepare("UPDATE windows SET quote_up=? WHERE close=?").bind(qa, o + W).run(); }
      }
    } catch (e) {}
  }
  // Finish windows that have closed, using the tick nearest the close.
  const { results } = await db.prepare("SELECT close, strike FROM windows WHERE end IS NULL AND close <= ?").bind(now).all();
  for (const w of results) {
    const e = await db.prepare("SELECT p FROM ticks WHERE t BETWEEN ? AND ? ORDER BY ABS(t - ?) LIMIT 1").bind(w.close - 90, w.close + 90, w.close).first("p");
    if (e != null) {
      const pr = (await db.prepare("SELECT t,p FROM ticks WHERE t BETWEEN ? AND ?").bind(w.close - W - 50, w.close + 50).all()).results, path = []; let ok = 0;
      for (let i = 0; i <= 15; i++) { const t = w.close - W + i * 60; let b = null, bd = 46; for (const r of pr) { const d = Math.abs(r.t - t); if (d < bd) { bd = d; b = r.p; } } path.push(b); if (b != null) ok++; }
      const sa = await db.prepare("SELECT AVG(p) a FROM ticks WHERE t BETWEEN ? AND ?").bind(w.close - 60, w.close).first("a");
      await db.prepare("UPDATE windows SET end=?, up=?, path=?, settle_avg=? WHERE close=?").bind(e, e >= w.strike ? 1 : 0, ok >= 12 ? JSON.stringify(path) : null, sa || null, w.close).run();
    }
  }
  return true;
}

const kCache = new Map(); // short per-instance cache so many refreshes = one Kalshi request
async function kalshiProxy(req, u) {
  if (req.method !== "GET") return new Response("Method not allowed", {status: 405});
  const rest = u.pathname.slice("/api/kalshi".length);
  let upstream = null;
  const KB = "https://external-api.kalshi.com/trade-api/v2";
  const intP = (k) => { const v = u.searchParams.get(k);
    return v != null && /^\d{1,12}$/.test(v) ? v : null; };
  const cursor = u.searchParams.get("cursor");
  if (cursor != null && !/^[A-Za-z0-9._-]{1,200}$/.test(cursor))
    return new Response("Bad request", {status: 400});
  const page = (maxLimit) => {
    const limit = Math.min(maxLimit, Math.max(1,
      parseInt(u.searchParams.get("limit") || "10", 10) || 10));
    let out = "&limit=" + limit;
    if (cursor) out += "&cursor=" + encodeURIComponent(cursor);
    for (const k of ["min_close_ts", "max_close_ts", "min_ts", "max_ts"]) {
      const v = intP(k); if (v) out += "&" + k + "=" + v;
    }
    return out;
  };
  if (rest === "/exchange/status" || rest === "/exchange/schedule") {
    upstream = KB + rest; // v84 maintenance diagnosis (read-only)
  } else if (rest === "/historical/cutoff") {
    upstream = KB + "/historical/cutoff";
  } else if (rest === "/markets" || rest === "/historical/markets") {
    const series = u.searchParams.get("series_ticker") || "KXBTC15M";
    if (series !== "KXBTC15M") return new Response("Bad request", {status: 400});
    if (rest === "/historical/markets") {
      upstream = KB + "/historical/markets?series_ticker=KXBTC15M" + page(1000);
    } else {
      const status = u.searchParams.get("status") || "open";
      if (!["open", "closed", "settled"].includes(status))
        return new Response("Bad request", {status: 400});
      upstream = KB + "/markets?series_ticker=KXBTC15M&status=" + status +
        page(status === "settled" ? 1000 : 10);
    }
  } else if (/^\/(?:series\/KXBTC15M\/markets|historical\/markets)\/KXBTC15M-[A-Za-z0-9-]+\/candlesticks$/.test(rest)) {
    const st = intP("start_ts"), en = intP("end_ts");
    const per = u.searchParams.get("period_interval") || "1";
    if (!st || !en || !["1", "60", "1440"].includes(per))
      return new Response("Bad request", {status: 400});
    upstream = KB + rest + "?start_ts=" + st + "&end_ts=" + en +
      "&period_interval=" + per;
  } else if (rest === "/markets/trades" || rest === "/historical/trades") {
    const tk = u.searchParams.get("ticker") || "";
    if (!/^KXBTC15M-[A-Za-z0-9-]+$/.test(tk))
      return new Response("Bad request", {status: 400});
    upstream = KB + rest + "?ticker=" + encodeURIComponent(tk) + page(1000);
  } else {
    const m = rest.match(/^\/markets\/(KXBTC15M-[A-Za-z0-9-]+)$/);
    if (!m) return new Response("Not found", {status: 404});
    upstream = KB + "/markets/" + encodeURIComponent(m[1]);
  }
  const histCache = rest.startsWith("/historical/") || rest.includes("/candlesticks");
  const cacheMs = histCache ? 3600000 : 10000;
  const reply = (body, status) => new Response(body, {status, headers: {"Content-Type": "application/json", "Cache-Control": histCache ? "public, max-age=3600, s-maxage=3600" : "public, max-age=10, s-maxage=10, stale-while-revalidate=20"}});
  const hit = kCache.get(upstream), age = hit ? Date.now() - hit.at : Infinity;
  if (age < cacheMs) return reply(hit.body, 200);
  const r = await fetch(upstream, {headers: {"Accept": "application/json", "User-Agent": "btc15-paper-trader"}});
  const body = await r.text();
  if (r.ok) { if (kCache.size > 50) kCache.clear(); kCache.set(upstream, {body, at: Date.now()}); }
  else if (r.status === 429 && age < 15000) return reply(hit.body, 200);
  return reply(body, r.status);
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

function validAiEndpoint(endpoint) {
  try { const u = new URL(endpoint); if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h === "metadata.google.internal") return false;
    if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  } catch(e) { return false; }
}
async function runAiCall(env, endpoint, model, apiKey, messages) {
  if (!validAiEndpoint(endpoint)) throw new Error("AI endpoint must be a public HTTPS URL");
  const safeMessages = (Array.isArray(messages) ? messages : []).slice(0, 6).map(m => ({role: ["system","user","assistant"].includes(m && m.role) ? m.role : "user", content: String((m && m.content) || "").slice(0, 6000)}));
  const headers = {"Content-Type": "application/json"};
  if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
  let res;
  try { res = await fetch(endpoint, {method: "POST", headers, signal: ctl.signal, body: JSON.stringify({model: String(model || "gpt-4o-mini").slice(0,120), temperature: 0.2, messages: safeMessages})}); }
  finally { clearTimeout(timer); }
  if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text().catch(()=>"")).slice(0,160));
  const text = (await res.text()).slice(0, 200000);
  const data = JSON.parse(text);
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
    await db.prepare("INSERT OR REPLACE INTO ai_calls (close, at, call, confidence, reason, err, path) VALUES (?,?,?,?,?,NULL,?)")
      .bind(close, now, r.call, r.confidence, r.reason, r.path ? JSON.stringify(r.path) : null).run();
  } catch (e) {
    const msg = e && e.message ? e.message : "AI call failed";
    await db.prepare("INSERT OR REPLACE INTO ai_calls (close, at, call, confidence, reason, err) VALUES (?,?,?,?,?,?)")
      .bind(close, now, "WAIT", 50, "Worker AI polling failed", msg.slice(0, 200)).run();
  }
}


// ===== Kalshi LIVE connector (/api/klive/*). REAL money production API.
// (The separate read-only /api/kalshi/* proxy above serves public market data and cannot place orders.) =====
const KBASE = "https://external-api.kalshi.com/trade-api/v2";
let kkey = null, kready = false;
async function kcreds(env, db){let cfg={};try{cfg=JSON.parse((await db.prepare("SELECT v FROM meta WHERE k='kconfig'").first("v"))||"{}");}catch(e){}return{keyId:(env.KALSHI_KEY_ID||cfg.keyId||"").trim(),pem:env.KALSHI_PRIVATE_KEY||cfg.privateKey||"",cfg};}
// Wrap a PKCS#1 RSA key (Kalshi's download format) as PKCS#8, which WebCrypto requires.
function derWrap(tag, body) { const n = body.length, len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]; return Uint8Array.from([tag, ...len, ...body]); }
function pkcs1to8(k) { return derWrap(0x30, [2, 1, 0, 0x30, 13, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 13, 1, 1, 1, 5, 0, ...derWrap(4, k)]); }
async function kimport(env, db) {
  const cred=await kcreds(env,db); if (kkey && kkey.pem===cred.pem) return kkey;
  const pem = (cred.pem || "").replace(/\\n/g, "\n");
  if (!pem.trim()) throw new Error("KALSHI_PRIVATE_KEY secret is not set");
  let der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  if (/BEGIN RSA PRIVATE KEY/.test(pem)) der = pkcs1to8(der);
  try { kkey = {pem, alg: "ed", key: await crypto.subtle.importKey("pkcs8", der, {name: "Ed25519"}, false, ["sign"])}; }
  catch (e) { kkey = {pem, alg: "rsa", key: await crypto.subtle.importKey("pkcs8", der, {name: "RSA-PSS", hash: "SHA-256"}, false, ["sign"])}; }
  return kkey;
}
async function kcall(env, db, method, path, body) {
  const cred=await kcreds(env,db), k = await kimport(env, db), ts = String(Date.now()), signed = "/trade-api/v2" + path.split("?")[0], msg = new TextEncoder().encode(ts + method + signed);
  const sig = k.alg === "ed" ? await crypto.subtle.sign({name: "Ed25519"}, k.key, msg) : await crypto.subtle.sign({name: "RSA-PSS", saltLength: 32}, k.key, msg);
  const r = await fetch(KBASE + path, {method, headers: {"Content-Type": "application/json", "KALSHI-ACCESS-KEY": cred.keyId, "KALSHI-ACCESS-TIMESTAMP": ts, "KALSHI-ACCESS-SIGNATURE": btoa(String.fromCharCode(...new Uint8Array(sig)))}, body: body ? JSON.stringify(body) : undefined});
  return {ok: r.ok, status: r.status, j: await r.json().catch(() => ({}))};
}
const kerr = (r) => { const e = r.j && (r.j.message || r.j.error || r.j.code); return typeof e === "string" ? e : e ? JSON.stringify(e).slice(0, 200) : "Kalshi rejected the request (" + r.status + ")"; };
async function kroute(req, env, u, db, j) {
  if (!kready) { await db.prepare("CREATE TABLE IF NOT EXISTS korders (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, ticker TEXT, side TEXT, count INTEGER, price INTEGER, ref TEXT, status TEXT, resp TEXT)").run(); kready = true; }
  const err = (m, s = 400) => new Response(JSON.stringify({error: m}), {status: s, headers: {"Content-Type": "application/json"}});
  const killVal = await db.prepare("SELECT v FROM meta WHERE k='kkill'").first("v"); let killed = killVal !== "0"; const forceKill = async () => { killed = true; await db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('kkill','1')").run(); }; const p = u.pathname.replace(/^\/api\/klive\//,""); const cred0=await kcreds(env,db), kcfg=cred0.cfg||{};
  const day = Math.floor(Date.now() / 86400000) * 86400;
  try {
    if (p === "config" && req.method === "POST") { const b=await req.json().catch(()=>({}));
      const prev=kcfg, next={keyId:String(b.keyId||prev.keyId||"").slice(0,120),privateKey:String(b.privateKey||prev.privateKey||"").slice(0,8000),
      maxCount:Math.min(25,Math.max(1,+b.maxCount||+prev.maxCount||5)),maxMarket:Math.min(5,Math.max(1,+b.maxMarket||+prev.maxMarket||2)),maxDay:Math.min(100,Math.max(1,+b.maxDay||+prev.maxDay||25))};
      await db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('kconfig',?)").bind(JSON.stringify(next)).run(); kkey=null; await forceKill();
      return j({killed:true,safetyReset:true,keyConfigured:!!((env.KALSHI_KEY_ID||next.keyId)&&(env.KALSHI_PRIVATE_KEY||next.privateKey)),maxCount:next.maxCount,maxMarket:next.maxMarket,maxDay:next.maxDay}); }
    if (p === "config" && req.method === "DELETE") { await db.prepare("DELETE FROM meta WHERE k='kconfig'").run(); kkey=null; await forceKill(); return j({cleared:true,killed:true,safetyReset:true}); }
    if (p === "status") {
      const t = await db.prepare("SELECT COUNT(*) n, COALESCE(SUM(count*price),0) s FROM korders WHERE t >= ? AND status IN ('ok','pending')").bind(day).first();
      let balance = null, authError = null; const configured = !!(cred0.keyId && cred0.pem);
      if (configured) { const r = await kcall(env, db, "GET", "/portfolio/balance"); if (r.ok) balance = r.j.balance; else { authError = "Kalshi rejected key: " + kerr(r) + " — re-check Key ID + private key pair"; if (r.status === 401 || r.status === 403 || /auth/i.test(kerr(r))) await forceKill(); } }
      return j({live: true, keyConfigured: configured, killed, balance, authError, ordersToday: t.n, spentToday: t.s / 100});
    }
    if (p === "kill" && req.method === "POST") { const b = await req.json().catch(() => ({})); await db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('kkill',?)").bind(b.on === false ? "0" : "1").run(); return j({killed: b.on !== false}); }
    if (p === "orders") return j((await db.prepare("SELECT t,ticker,side,count,price,status FROM korders ORDER BY id DESC LIMIT 20").all()).results);
    if (p === "markets") { const r = await kcall(env, db, "GET", "/markets?series_ticker=KXBTC15M&status=open&limit=5"); return r.ok ? j((r.j.markets || []).map((m) => ({ticker: m.ticker, close: m.close_time}))) : err(kerr(r), r.status); }
    if (p === "order" && req.method === "POST") {
      if (killed) return err("Kill switch is on", 403);
      if (!cred0.keyId || !cred0.pem) return err("Kalshi live key is not configured");
      const b = await req.json().catch(() => ({})), maxC = Math.min(25, Math.max(1, +kcfg.maxCount || +env.KALSHI_MAX_COUNT || 5)), maxMk = Math.min(5, Math.max(1, +kcfg.maxMarket || +env.KALSHI_MAX_ORDERS_PER_MARKET || 2)), maxDay = Math.min(100, Math.max(1, +kcfg.maxDay || +env.KALSHI_MAX_DAILY_SPEND || 25));
      const count = Math.floor(+b.count), price = Math.round(+b.price), side = b.side === "yes" || b.side === "no" ? b.side : null;
      if (!/^KXBTC15M-[A-Z0-9-]+$/.test(b.ticker || "")) return err("Only KXBTC15M markets are allowed");
      if (!side || !(count >= 1) || !(price >= 1 && price <= 99)) return err("Bad order");
      const trimmed = count > maxC; const sendCount = trimmed ? maxC : count;
      const ref = String(b.ref || "").slice(0, 80);
      if (ref && await db.prepare("SELECT id FROM korders WHERE ref=? AND status IN ('ok','pending')").bind(ref).first()) return err("This bet was already sent", 409);
      const row = await db.prepare("INSERT INTO korders (t,ticker,side,count,price,ref,status,resp) VALUES (?,?,?,?,?,?,'pending','') RETURNING id").bind(Math.floor(Date.now() / 1000), b.ticker, side, count, price, ref).first("id");
      const sp = await db.prepare("SELECT COALESCE(SUM(count*price),0) s FROM korders WHERE t >= ? AND status IN ('ok','pending')").bind(day).first("s");
      const mk = await db.prepare("SELECT COUNT(*) n FROM korders WHERE ticker=? AND status IN ('ok','pending')").bind(b.ticker).first("n");
      if (sp / 100 > maxDay || mk > maxMk) { await db.prepare("DELETE FROM korders WHERE id=?").bind(row).run(); return err(mk > maxMk ? "Order limit for this market reached" : "Daily live spend limit of $" + maxDay + " reached"); }
      // A thrown request or a 5xx leaves the row "pending", so it still counts against the caps.
      const r = await kcall(env, db, "POST", "/portfolio/events/orders", {ticker: b.ticker, client_order_id: crypto.randomUUID(), side: side === "yes" ? "bid" : "ask", count: sendCount.toFixed(2), price: ((side === "yes" ? price : 100 - price) / 100).toFixed(4), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross"});
      const filled = r.ok ? Number(r.j.fill_count || 0) : 0;
      const status = r.ok ? (filled > 0 ? "ok" : "nofill") : r.status >= 500 ? "pending" : "fail";
      await db.prepare("UPDATE korders SET status=?, count=?, resp=? WHERE id=?").bind(status, filled > 0 ? filled : count, JSON.stringify(r.j).slice(0, 500), row).run();
      if (!r.ok && (r.status === 401 || r.status === 403 || /auth/i.test(kerr(r)))) await forceKill();
      return r.ok ? j({order_id: r.j.order_id || "sent", filled, trimmed, requested: count}) : err(kerr(r), r.status || 502);
    }
  } catch (e) { return err(String(e.message || e), 500); }
  return err("Not found", 404);
}


// ---------- Background paper trader (runs on cron while app is closed) ----------
const BG_DEFAULTS = {enabled:false, mode:"signal", stake:10, stakePct:0, minEdge:4, minPw:55, maxPerWindow:3, maxOpen:3,
  tradeCooldownOn:true, cooldownSec:45, activeTradeLimitOn:true, minLeft:90, dailyLossOn:true, dailyLossLimit:40,
  lossStreakN:2, lossStreakMin:15, startBalance:1000, freeSide:"lean"};
async function bgConfig(db) {
  try { return Object.assign({}, BG_DEFAULTS, JSON.parse((await aiGet(db,"bg_config")) || "{}")); }
  catch(e) { return Object.assign({}, BG_DEFAULTS); }
}
async function bgState(db, cfg) {
  try { const st = JSON.parse((await aiGet(db,"bg_state")) || "null"); if (st && Number.isFinite(st.balance)) return st; } catch(e) {}
  return {balance: cfg.startBalance || 1000, lastEntry:0, cooldownUntil:0, lossStreak:0, lastWhy:"not started", lastRun:0};
}
const bgSaveState = (db, st) => aiSet(db, "bg_state", JSON.stringify(st));
const bgFee = (n,c) => { const p=c/100; return Math.ceil(0.07*n*p*(1-p)*100-1e-9)/100; };
async function bgMarket() {
  try {
    const now0 = Math.floor(Date.now()/1000);
    const r = await fetch("https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=10&min_close_ts=" + (now0 - 60) + "&max_close_ts=" + (now0 + 1800), {headers:{"Accept":"application/json","User-Agent":"livepred-bg"}});
    if (!r.ok) return null;
    const d = await r.json(), now = Date.now()/1000;
    const ms = (d.markets||[]).filter(m=>!["closed","settled","finalized","initialized"].includes(m.status))
      .map(m=>({ticker:m.ticker,open:Date.parse(m.open_time)/1000,close:Date.parse(m.close_time)/1000,
      strike:parseFloat(m.floor_strike), ya:Math.round(parseFloat(m.yes_ask_dollars)*100), na:Math.round(parseFloat(m.no_ask_dollars)*100)}))
      .filter(m=>m.close>now && m.open<=now+1 && m.strike>0).sort((a,b)=>a.close-b.close);
    return ms[0] || null;
  } catch(e) { return null; }
}
async function bgSettle(db, st, cfg) {
  const now = Math.floor(Date.now()/1000);
  const open = (await db.prepare("SELECT * FROM bg_trades WHERE status='open' AND close<=?").bind(now).all()).results || [];
  for (const q of open) {
    const w = await db.prepare("SELECT strike,end,settle_avg FROM windows WHERE close=?").bind(q.close).first();
    if (!w || !(w.end>0) || !(w.strike>0)) {
      // v78: recorder missed this window — expire after 2h with refund
      // instead of staying open forever and stalling the trader.
      if (now - q.close > 7200) {
        st.balance += q.cost + q.fee;
        await db.prepare("UPDATE bg_trades SET status='void',pnl=0 WHERE id=?").bind(q.id).run();
      }
      continue;
    }
    // v78: grade against the same basis entry used — Kalshi strike stored
    // on the trade (q.strike when present) and settlement average.
    const strike = q.strike > 0 ? q.strike : w.strike;
    const settlePx = w.settle_avg > 0 ? w.settle_avg : w.end;
    const win = (settlePx >= strike) === (q.side === "UP");
    const pnl = (win ? q.n : 0) - q.cost - q.fee;
    st.balance += (win ? q.n : 0);
    st.lossStreak = pnl < 0 ? (st.lossStreak||0)+1 : 0;
    if (cfg.tradeCooldownOn !== false && cfg.lossStreakN > 0 && st.lossStreak >= cfg.lossStreakN) {
      st.cooldownUntil = now + Math.max(1,cfg.lossStreakMin||15)*60; st.lossStreak = 0;
    }
    await db.prepare("UPDATE bg_trades SET status=?,pnl=? WHERE id=?").bind(win?"won":"lost",pnl,q.id).run();
  }
}
async function bgLoop(env, recorded) {
  const db = env.DB; await init(db);
  const cfg = await bgConfig(db);
  if (!cfg.enabled) return;
  if (!recorded) await record(env, true);
  const st = await bgState(db, cfg), now = Math.floor(Date.now()/1000);
  st.lastRun = now;
  await bgSettle(db, st, cfg);
  const done = async (why) => { st.lastWhy = why; await bgSaveState(db, st); };
  const tick = await db.prepare("SELECT t,p FROM ticks ORDER BY t DESC LIMIT 1").first();
  if (!tick || now - tick.t > 150) return done("waiting for fresh BTC price");
  const open = Math.floor(now/W)*W, close = open+W, left = close-now;
  const winRow = await db.prepare("SELECT strike FROM windows WHERE close=?").bind(close).first();
  const market = await bgMarket();
  const strike = (market && Math.abs(market.close-close) < 120 && market.strike) || (winRow && winRow.strike) || tick.p;
  if (left < Math.max(30, cfg.minLeft || 90)) return done("too close to window end");
  if (cfg.tradeCooldownOn !== false && st.cooldownUntil && now < st.cooldownUntil) return done("loss-streak cooldown");
  if (cfg.tradeCooldownOn !== false && now - (st.lastEntry||0) < Math.max(0,cfg.cooldownSec||0)) return done("trade cooldown");
  const openRows = (await db.prepare("SELECT * FROM bg_trades WHERE status='open'").all()).results || [];
  if (cfg.activeTradeLimitOn !== false && cfg.maxOpen > 0 && openRows.length >= cfg.maxOpen) return done("active trade limit reached");
  const windowRows = openRows.filter(q=>q.close===close);
  const allWindow = (await db.prepare("SELECT COUNT(*) n FROM bg_trades WHERE close=?").bind(close).first("n")) || 0;
  if (allWindow >= Math.max(1,cfg.maxPerWindow||3)) return done("max bets this window reached");
  if (cfg.dailyLossOn && cfg.dailyLossLimit > 0) {
    const day = Math.floor(now/86400)*86400;
    const pnl = await db.prepare("SELECT COALESCE(SUM(pnl),0) s FROM bg_trades WHERE t>=? AND pnl IS NOT NULL").bind(day).first("s");
    if (pnl <= -Math.abs(cfg.dailyLossLimit)) return done("daily loss limit reached");
  }
  // Volatility from actual recorded windows, fallback calm default.
  const hist = (await db.prepare("SELECT strike,end FROM windows WHERE end IS NOT NULL AND strike>0 ORDER BY close DESC LIMIT 100").all()).results || [];
  let sigma = 0.0016;
  if (hist.length >= 8) sigma = clamp(Math.sqrt(hist.reduce((a,w)=>a+Math.log(w.end/w.strike)**2,0)/hist.length), 0.0004, 0.01);
  const pUp = clamp(phi(Math.log(tick.p/strike)/(sigma*Math.sqrt(Math.max(left,1)/W))), 0.01, 0.99);
  const free = cfg.mode === "free";
  const side = free ? (cfg.freeSide==="random" ? (Math.random()<0.5?"UP":"DOWN") : (pUp>=0.5?"UP":"DOWN")) : (pUp>=0.5?"UP":"DOWN");
  const pw = side==="UP" ? pUp : 1-pUp;
  let ask = market && Math.abs(market.close-close)<120 ? (side==="UP"?market.ya:market.na) : null;
  if (!(ask>=1 && ask<=99)) ask = clamp(Math.round(pw*100)+1,1,99);
  const edge = pw*100 - ask;
  if (!free && edge < (cfg.minEdge||4)) return done("best edge "+edge.toFixed(1)+"c under "+(cfg.minEdge||4)+"c minimum");
  if (!free && pw*100 < (cfg.minPw||0)) return done("win chance under minimum");
  const stake = cfg.stakePct>0 ? Math.max(1, st.balance*cfg.stakePct/100) : Math.max(1,cfg.stake||10);
  const n = Math.floor(stake/(ask/100)+1e-9), cost = n*ask/100, fee = bgFee(n,ask);
  if (n<1 || cost+fee>st.balance) return done("not enough background paper balance");
  const exposure = windowRows.reduce((a,q)=>a+q.cost+q.fee,0);
  if (exposure+cost+fee > Math.max(0, st.balance*0.08) && !free) return done("per-window exposure cap");
  const id = "bg-"+close+"-"+now+"-"+Math.random().toString(36).slice(2,8);
  st.balance -= cost+fee; st.lastEntry = now;
  await db.prepare("INSERT INTO bg_trades (id,t,close,ticker,side,n,price,cost,fee,status,pnl,reason,strike) VALUES (?,?,?,?,?,?,?,?,?,'open',NULL,?,?)")
    .bind(id,now,close,market?market.ticker:null,side,n,ask,cost,fee,(free?"free-fire":"signal")+" edge "+edge.toFixed(1)+"c pw "+Math.round(pw*100)+"%",strike).run();
  return done("entered "+side+" "+n+" @ "+ask+"c");
}
async function bgStatus(db) {
  const cfg = await bgConfig(db), st = await bgState(db,cfg);
  const open = (await db.prepare("SELECT * FROM bg_trades WHERE status='open' ORDER BY t DESC LIMIT 20").all()).results || [];
  const recent = (await db.prepare("SELECT * FROM bg_trades ORDER BY t DESC LIMIT 20").all()).results || [];
  const agg = await db.prepare("SELECT COUNT(*) n, COALESCE(SUM(pnl),0) pnl, SUM(CASE WHEN pnl>0 THEN 1 ELSE 0 END) w, SUM(CASE WHEN pnl<0 THEN 1 ELSE 0 END) l FROM bg_trades WHERE pnl IS NOT NULL").first();
  return {config:cfg,state:st,open,recent,record:agg};
}

// ===== Live Check (/api/live-check) — temporary scrubbed diagnostic link.
// User explicitly taps Share in the app; snapshot expires (default 30m),
// owner token (hash stored) required to update/revoke, code is the only
// read capability. No keys/secrets: payload scrubbed server-side too.
const LC_MAX_BYTES = 65536, LC_MAX_TTL_MIN = 120;
function lcCors(req) {
  const o = req.headers.get("Origin") || "";
  const ok = /^https:\/\/([a-z0-9-]+\.)*workers\.dev$/.test(o) ||
    /^https:\/\/[a-z0-9-]+\.github\.io$/.test(o) ||
    o === "https://localhost" || o === "capacitor://localhost" ||
    /^http:\/\/localhost(:\d+)?$/.test(o);
  return ok ? {"Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Live-Check-Token",
    "Vary": "Origin"} : {};
}
async function lcHash(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function lcRandom(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function lcScrub(v, depth) {
  if (depth > 8) return null;
  if (Array.isArray(v)) return v.slice(0, 200).map(x => lcScrub(x, depth + 1));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v).slice(0, 200)) {
      if (/api[_-]?key|private|secret|password|authorization|webhook|recorder[_-]?token/i.test(k)) continue;
      if (/^token$/i.test(k)) continue;
      out[k] = lcScrub(val, depth + 1);
    }
    return out;
  }
  if (typeof v === "string") return v
    .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[scrubbed key]")
    .replace(/\b(sk|csk|gsk)-[A-Za-z0-9_-]{8,}\b/g, "[scrubbed key]")
    .slice(0, 20000);
  return v;
}
function lcEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g,
    c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
}
async function lcTable(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS live_checks (code_hash TEXT PRIMARY KEY, token_hash TEXT, payload TEXT, created INTEGER, updated INTEGER, expires INTEGER, updates INTEGER)").run();
}
async function liveCheckRoute(req, env, u) {
  const cors = lcCors(req);
  const j = (o, status = 200) => new Response(JSON.stringify(o),
    {status, headers: {"Content-Type": "application/json", ...cors}});
  if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors});
  if (!env.DB) return j({error: "Live Check storage (D1) is not bound on this Worker."}, 503);
  const db = env.DB; await init(db); await lcTable(db);
  const now = Date.now();
  await db.prepare("DELETE FROM live_checks WHERE expires < ?").bind(now).run().catch(() => {});
  const parts = u.pathname.split("/").filter(Boolean); // api, live-check, [code], [update]
  const code = parts[2] || "", action = parts[3] || "";
  async function readPayload() {
    const text = await req.text();
    if (text.length > LC_MAX_BYTES) return {err: "Snapshot too large (64KB cap)."};
    let b; try { b = JSON.parse(text || "{}"); } catch (e) { return {err: "Invalid JSON."}; }
    if (!b.payload || typeof b.payload !== "object") return {err: "Missing diagnostic payload."};
    return {body: b, payload: lcScrub(b.payload, 0)};
  }
  if (!code && req.method === "POST") {
    const recent = await db.prepare("SELECT COUNT(*) n FROM live_checks WHERE created > ?")
      .bind(now - 3600000).first("n");
    if (recent >= 60) return j({error: "Too many live checks created this hour — wait a bit."}, 429);
    const r = await readPayload(); if (r.err) return j({error: r.err}, 400);
    const ttlMin = clamp(Math.round(+r.body.ttlMin || 30), 5, LC_MAX_TTL_MIN);
    const newCode = lcRandom(18), token = lcRandom(24);
    const expires = now + ttlMin * 60000;
    await db.prepare("INSERT INTO live_checks (code_hash,token_hash,payload,created,updated,expires,updates) VALUES (?,?,?,?,?,?,0)")
      .bind(await lcHash(newCode), await lcHash(token), JSON.stringify(r.payload), now, now, expires).run();
    return j({ok: true, code: newCode, token, expires,
      url: u.origin + "/api/live-check/" + newCode});
  }
  if (!code || !/^[A-Za-z0-9_-]{16,64}$/.test(code)) return j({error: "Live check not found or expired."}, 404);
  const row = await db.prepare("SELECT token_hash,payload,created,updated,expires,updates FROM live_checks WHERE code_hash=?")
    .bind(await lcHash(code)).first();
  if (!row || row.expires < now) return j({error: "Live check not found or expired."}, 404);
  if (req.method === "GET" && !action) {
    const payload = JSON.parse(row.payload);
    const wantJson = u.searchParams.get("format") === "json" ||
      /application\/json/.test(req.headers.get("Accept") || "");
    if (wantJson) return j({ok: true, created: row.created, updated: row.updated,
      expires: row.expires, updates: row.updates, payload});
    const report = lcEsc(payload.report || payload.readinessReport || "");
    const summary = lcEsc(payload.readiness && payload.readiness.summary || "");
    const html = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
      "<title>Livepred Live Check</title><body style='font-family:system-ui;background:#0b1220;color:#e5edf7;padding:16px;max-width:900px;margin:auto'>" +
      "<h1>Livepred Live Check</h1><p>Snapshot updated " + lcEsc(new Date(row.updated).toISOString()) +
      " · expires " + lcEsc(new Date(row.expires).toISOString()) + " · updates " + row.updates + "</p>" +
      (summary ? "<p><b>" + summary + "</b></p>" : "") +
      "<p>Scrubbed diagnostic only — no keys or secrets. JSON: add ?format=json</p>" +
      "<pre style='white-space:pre-wrap;background:#111c30;padding:12px;border-radius:12px'>" + report + "</pre>" +
      "<details><summary>Full JSON</summary><pre style='white-space:pre-wrap'>" +
      lcEsc(JSON.stringify(payload, null, 2)) + "</pre></details></body>";
    return new Response(html, {headers: {"Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store", ...cors}});
  }
  const token = req.headers.get("X-Live-Check-Token") || "";
  if (!token || await lcHash(token) !== row.token_hash)
    return j({error: "Owner token missing or wrong — only the sharing app can update/revoke."}, 403);
  if (req.method === "POST" && action === "update") {
    if (now - row.updated < 10000) return j({error: "Updating too fast — wait 10s between snapshots."}, 429);
    if (row.updates >= 200) return j({error: "Update limit reached — create a new live check."}, 429);
    const r = await readPayload(); if (r.err) return j({error: r.err}, 400);
    await db.prepare("UPDATE live_checks SET payload=?,updated=?,updates=updates+1 WHERE code_hash=?")
      .bind(JSON.stringify(r.payload), now, await lcHash(code)).run();
    return j({ok: true, updated: now, expires: row.expires});
  }
  if (req.method === "DELETE" && !action) {
    await db.prepare("DELETE FROM live_checks WHERE code_hash=?").bind(await lcHash(code)).run();
    return j({ok: true, revoked: true});
  }
  return j({error: "Not found"}, 404);
}

// ---- Optional web password gate (off unless WEB_GATE_PASSWORD_HASH secret set) ----
// Server-side check before static app files are served. Does not hide client JS
// from anyone who has the password/APK/repo; see GATE-SETUP.md. /api/* keeps its
// existing auth rules; update.json + APK stay reachable for the app updater.
async function gateSha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function gateEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function gateCookieValue(env) { return gateSha256Hex("lp-gate:" + env.WEB_GATE_PASSWORD_HASH); }
async function gateAuthed(req, env) {
  if (!env.WEB_GATE_PASSWORD_HASH) return true;
  const m = /(?:^|;\s*)lp_gate=([0-9a-f]{64})/.exec(req.headers.get("Cookie") || "");
  return !!m && gateEq(m[1], await gateCookieValue(env));
}
function gateLoginPage() {
  const html = "<!doctype html><html><head><meta charset='utf-8'>" +
    "<meta name='viewport' content='width=device-width,initial-scale=1'>" +
    "<title>Livepred</title><style>body{background:#050508;color:#fff;font-family:system-ui,sans-serif;" +
    "display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}" +
    ".box{text-align:center;padding:24px}h1{letter-spacing:4px;margin:0}" +
    ".sub{color:#ff2d37;letter-spacing:6px;font-size:13px;margin:6px 0 28px}" +
    "input{background:#111;border:1px solid #333;color:#fff;padding:12px 16px;border-radius:10px;" +
    "font-size:16px;width:240px;text-align:center}button{display:block;margin:14px auto 0;" +
    "background:#dc1e28;color:#fff;border:0;padding:12px 32px;border-radius:10px;font-size:16px;cursor:pointer}" +
    "#err{color:#ff2d37;min-height:20px;font-size:14px}</style></head><body><div class='box'>" +
    "<h1>LIVEPRED</h1><div class='sub'>LIVE PREDATOR</div>" +
    "<form id='f'><input id='p' type='password' placeholder='Password' autocomplete='current-password' autofocus>" +
    "<button type='submit'>Enter</button><div id='err'></div></form></div>" +
    "<script>document.getElementById('f').addEventListener('submit',async(e)=>{e.preventDefault();" +
    "const r=await fetch('/api/gate/login',{method:'POST',headers:{'Content-Type':'application/json'}," +
    "body:JSON.stringify({password:document.getElementById('p').value})});" +
    "if(r.ok)location.reload();else document.getElementById('err').textContent='Wrong password';});</script>" +
    "</body></html>";
  return new Response(html, {status: 401, headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}});
}

export default {
  scheduled(event, env, ctx) { ctx.waitUntil((async () => { const rec = await record(env); await aiLoop(env); await bgLoop(env, !!rec); })()); },
  async fetch(req, env) {
    const j = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {"Content-Type": "application/json"}});
    const u = new URL(req.url);
    if (u.pathname === "/api/gate/status")
      return j({enabled: !!env.WEB_GATE_PASSWORD_HASH, authed: await gateAuthed(req, env)});
    if (u.pathname === "/api/gate/login" && req.method === "POST") {
      if (!env.WEB_GATE_PASSWORD_HASH) return j({ok: true, enabled: false});
      const b = await req.json().catch(() => ({}));
      const hash = await gateSha256Hex(String(b.password || ""));
      if (!gateEq(hash, String(env.WEB_GATE_PASSWORD_HASH).toLowerCase()))
        return j({error: "Wrong password"}, 401);
      return new Response(JSON.stringify({ok: true}), {headers: {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        "Set-Cookie": "lp_gate=" + (await gateCookieValue(env)) +
          "; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"}});
    }
    if (!u.pathname.startsWith("/api/")) {
      // Static assets. Gate (when enabled) covers app files; updater files stay
      // reachable so the Android app keeps updating. Gate off = pass through.
      const open = u.pathname === "/update.json" || u.pathname.endsWith(".apk");
      if (!open && env.WEB_GATE_PASSWORD_HASH && !(await gateAuthed(req, env))) {
        if (u.pathname === "/" || u.pathname.endsWith(".html")) return gateLoginPage();
        return new Response("Locked", {status: 401, headers: {"Cache-Control": "no-store"}});
      }
      if (env.ASSETS) return env.ASSETS.fetch(req);
      return new Response("Not found", {status: 404});
    }
    if (u.pathname === "/api/live-check" || u.pathname.startsWith("/api/live-check/"))
      return liveCheckRoute(req, env, u);
    if (u.pathname.startsWith("/api/kalshi/")) return kalshiProxy(req, u);
    if (u.pathname === "/api/oembed") { const t = u.searchParams.get("url") || ""; let host = ""; try { host = new URL(t).hostname; } catch (e) {}
      if (!/(^|\.)(soundcloud\.com|snd\.sc)$/.test(host)) return j({error: "Only SoundCloud links"}, 400);
      const r = await fetch("https://soundcloud.com/oembed?format=json&url=" + encodeURIComponent(t), {headers: {"Accept": "application/json"}});
      return new Response(await r.text(), {status: r.status, headers: {"Content-Type": "application/json", "Cache-Control": "public, max-age=3600"}}); }
    if (u.pathname === "/api/proxy" && req.method === "GET") {
      // v88 allowlist proxy for cross-exchange + RSS (browser CORS).
      const target = u.searchParams.get("url") || "";
      let th = ""; try { th = new URL(target).hostname; } catch (e) {}
      const okHosts = ["api.kraken.com","www.bitstamp.net","cointelegraph.com",
        "www.coindesk.com","bitcoinmagazine.com","www.federalreserve.gov",
        "www.btc-echo.de"];
      if (!okHosts.includes(th)) return j({error: "Proxy host not allowlisted"}, 403);
      try {
        const r = await fetch(target, {headers: {"Accept": "application/json, application/rss+xml, text/xml"},
          cf: {cacheTtl: th.includes("kraken") || th.includes("bitstamp") ? 30 : 600, cacheEverything: true}});
        return new Response(await r.text(), {status: r.status,
          headers: {"Content-Type": r.headers.get("Content-Type") || "text/plain",
            "Cache-Control": "public, max-age=60"}});
      } catch (e) { return j({error: "Proxy upstream unreachable"}, 502); }
    }
    if (!env.TOKEN || req.headers.get("Authorization") !== "Bearer " + env.TOKEN) return j({error:"Unauthorized — access token missing or does not match Worker TOKEN secret"}, 401);
    const db = env.DB; await init(db);
    if (u.pathname.startsWith("/api/kdemo/")) return j({error: "Demo route removed in v78: it pointed at production. Use /api/klive/* (REAL money, kill switch + caps) or paper mode."}, 410);
    if (u.pathname.startsWith("/api/klive/")) return kroute(req, env, u, db, j);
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
    if (u.pathname === "/api/bg/status" && req.method === "GET") return j(await bgStatus(db));
    if (u.pathname === "/api/bg/config" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const cfg = Object.assign({}, await bgConfig(db), b.config || {});
      cfg.enabled = !!cfg.enabled; cfg.mode = cfg.mode === "free" ? "free" : "signal";
      cfg.stake = clamp(+cfg.stake || 10, 1, 1000); cfg.maxPerWindow = clamp(Math.round(+cfg.maxPerWindow||3),1,12);
      cfg.maxOpen = clamp(Math.round(+cfg.maxOpen||3),0,20); cfg.cooldownSec = clamp(Math.round(+cfg.cooldownSec||0),0,3600);
      await aiSet(db, "bg_config", JSON.stringify(cfg));
      if (cfg.enabled) await record(env, true);
      return j(await bgStatus(db));
    }
    if (u.pathname === "/api/bg/reset" && req.method === "POST") {
      const cfg = await bgConfig(db);
      await db.prepare("DELETE FROM bg_trades").run();
      await bgSaveState(db, {balance:cfg.startBalance||1000,lastEntry:0,cooldownUntil:0,lossStreak:0,lastWhy:"reset",lastRun:0});
      return j(await bgStatus(db));
    }
    if (u.pathname === "/api/ai-config" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      await aiSet(db, "ai_endpoint", b.endpoint);
      await aiSet(db, "ai_model", b.model);
      await aiSet(db, "ai_key", b.apiKey);
      await aiSet(db, "ai_on", b.on ? "1" : "0");
      return j({ok: true});
    }
    if (u.pathname === "/api/ai-config" && req.method === "DELETE") {
      await aiSet(db, "ai_endpoint", ""); await aiSet(db, "ai_model", ""); await aiSet(db, "ai_key", ""); await aiSet(db, "ai_on", "0");
      return j({ok: true, cleared: true});
    }
    if (u.pathname === "/api/ai-latest" && req.method === "GET") {
      const row = await db.prepare("SELECT close,at,call,confidence,reason,err,path FROM ai_calls ORDER BY close DESC LIMIT 1").first();
      if (row && row.path) { try { row.path = JSON.parse(row.path); } catch(e) { row.path = null; } }
      return j(row || null);
    }
    if (u.pathname === "/api/ai-call" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!b.endpoint) return j({err: "No AI endpoint configured — set it in Configure."}, 400);
      try {
        // Delegate to runAiCall: SSRF endpoint check, message caps, 20s timeout, provider error detail.
        const out = await runAiCall(env, b.endpoint, b.model || "gpt-4o-mini", b.apiKey || "", b.messages || []);
        return j(Object.assign(out, {at: nowS()}));
      } catch (e) {
        const msg = e && e.message ? e.message : "AI call failed";
        if (/public HTTPS/.test(msg)) return j({err: "AI endpoint must be a public HTTPS URL (localhost Ollama/LM Studio is called directly by the browser, not via the Worker)."}, 400);
        if (/abort/i.test(msg)) return j({err: "AI provider timed out after 20s — try again.", provider: true}, 502);
        // Provider HTTP errors and unparseable replies: surface detail, client must not retry direct.
        return j({err: "AI provider: " + msg.slice(0, 220), provider: true}, 502);
      }
    }
    if (u.pathname === "/api/ticks") {
      const since = +u.searchParams.get("since") || 0;
      const { results } = await db.prepare("SELECT t,p FROM ticks WHERE t > ? ORDER BY t LIMIT 2000").bind(since).all();
      return j(results);
    }
    if (u.pathname === "/api/sync") {
      // v88 tablet<->web sync: windows/AI/journal/trades, recorded wins,
      // keys stripped client+server, token required (above).
      await db.prepare("CREATE TABLE IF NOT EXISTS sync_items (kind TEXT, id TEXT, json TEXT, rank INTEGER, updated INTEGER, PRIMARY KEY(kind,id))").run();
      const strip = (o) => { if (Array.isArray(o)) return o.map(strip);
        if (!o || typeof o !== "object") return o; const out = {};
        for (const [k, v] of Object.entries(o))
          if (!/api[_-]?key|secret|token|password|private[_-]?key|authorization/i.test(k)) out[k] = strip(v);
        return out; };
      const rank = (w) => /recorded|worker|native|proxy/.test(String((w && w.src) || "")) ? 2 :
        /kalshi-history|seed/.test(String((w && w.src) || "")) ? 0 : 1;
      if (req.method === "POST") {
        const b = strip(await req.json().catch(() => ({})));
        const now = Math.floor(Date.now() / 1000); let saved = 0;
        const put = async (kind, id, item, rk) => {
          if (!id) return;
          const cur = await db.prepare("SELECT rank FROM sync_items WHERE kind=? AND id=?").bind(kind, String(id)).first();
          if (cur && cur.rank > rk) return; // recorded wins
          await db.prepare("INSERT OR REPLACE INTO sync_items (kind,id,json,rank,updated) VALUES (?,?,?,?,?)")
            .bind(kind, String(id), JSON.stringify(item).slice(0, 200000), rk, now).run();
          saved++;
        };
        for (const w of (b.windows || []).slice(-500)) await put("window", w.close, w, rank(w));
        for (const x of (b.ai || []).slice(-200)) await put("ai", (x.at || "") + "|" + (x.close || ""), x, 1);
        for (const x of (b.journal || []).slice(-500)) await put("journal", (x.at || "") + "|" + (x.window || ""), x, 1);
        for (const x of (b.trades || []).slice(-200)) await put("trade", x.id || ((x.t || "") + "|" + (x.close || "") + "|" + (x.side || "")), x, 1);
        const n = await db.prepare("SELECT COUNT(*) n FROM sync_items WHERE kind='window'").first("n");
        return j({ok: true, saved, windows: Array.from({length: Math.min(n || 0, 1)}), windowCount: n || 0});
      }
      const grab = async (kind, limit) => {
        const {results} = await db.prepare("SELECT json FROM sync_items WHERE kind=? ORDER BY updated DESC LIMIT ?").bind(kind, limit).all();
        return results.map(r => { try { return JSON.parse(r.json); } catch (e) { return null; } }).filter(Boolean);
      };
      return j({windows: await grab("window", 500), ai: await grab("ai", 200),
        journal: await grab("journal", 500), trades: await grab("trade", 200)});
    }
    if (u.pathname === "/api/windows") {
      const since = +u.searchParams.get("since") || 0;
      const { results } = await db.prepare("SELECT close,open,strike,end,up,path,quote_up,settle_avg,flags FROM windows WHERE end IS NOT NULL AND close > ? ORDER BY close LIMIT 2000").bind(since).all();
      return j(results);
    }
    return new Response("Not found", {status: 404});
  },
};
