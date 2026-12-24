// Livepred Dev Link companion — run inside your GitHub Codespace:
//   node tools/livepred-dev-link.mjs
// Then forward port 8788 and paste the forwarded HTTPS URL + pairing code
// into Livepred Settings -> Developer -> Dev Link.
// Diagnostics/code-check only: no remote control, no trading, no arbitrary
// shell. Allowlisted checks only. Secrets are scrubbed and never logged.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFile} from "node:child_process";

const PORT = +(process.env.DEV_LINK_PORT || 8788);
const TOKEN = process.env.DEV_LINK_TOKEN ||
  crypto.randomBytes(4).toString("hex").toUpperCase();
const ROOT = process.cwd();
const INBOX = path.join(ROOT, "dev-link", "inbox");
fs.mkdirSync(INBOX, {recursive: true});

const scrub = (v) => {
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (/api[_-]?key|private|secret|password|token|authorization/i.test(k)) continue;
      out[k] = scrub(val);
    }
    return out;
  }
  if (typeof v === "string")
    return v.replace(/(api[_-]?key|private[_-]?key|token|secret|password|key)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[scrubbed]")
      .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[scrubbed key]")
      .replace(/\b(sk|csk|gsk)-[A-Za-z0-9_-]{8,}\b/g, "[scrubbed key]");
  return v;
};
const run = (cmd, args) => new Promise((res) => {
  execFile(cmd, args, {cwd: ROOT, timeout: 120000, maxBuffer: 1 << 20},
    (err, stdout, stderr) => res({ok: !err,
      out: String(stdout || stderr || "").slice(0, 4000)}));
});
async function repoInfo() {
  const [branch, commit, status] = await Promise.all([
    run("git", ["rev-parse", "--abbrev-ref", "HEAD"]),
    run("git", ["rev-parse", "--short", "HEAD"]),
    run("git", ["status", "--porcelain"])]);
  let repo = {};
  for (const cand of ["app.js", "files/livepred-optimized/app.js",
                      "livepred-optimized/app.js"]) {
    try {
      const src = fs.readFileSync(path.join(ROOT, cand), "utf8");
      const m = src.match(/LP_BUILD\s*=\s*\{[^}]*web:\s*"([^"]+)"[^}]*cache:\s*"([^"]+)"[^}]*android:\s*"([^"]+)"/);
      if (m) { repo = {web: m[1], webCache: m[2], android: m[3], file: cand}; break; }
    } catch (e) {}
  }
  return {branch: branch.out.trim(), commit: commit.out.trim(),
    dirtyFiles: status.out.trim() ? status.out.trim().split("\n").length : 0, repo};
}
function mismatch(app, repo) {
  const parts = [];
  if (repo.webCache && app.webCache && repo.webCache !== app.webCache)
    parts.push(`web cache app ${app.webCache} vs repo ${repo.webCache}`);
  if (repo.android && app.appVersion && String(repo.android) !== String(app.appVersion))
    parts.push(`app v${app.appVersion} vs repo v${repo.android}`);
  return {mismatch: parts.length > 0,
    note: parts.length ? "MISMATCH: " + parts.join(" · ") : "versions match repo"};
}
async function allowlistedChecks() {
  const results = [];
  const info = await repoInfo();
  results.push({name: "git", ok: !!info.commit,
    detail: `${info.branch} @ ${info.commit} · ${info.dirtyFiles} dirty file(s)`});
  const bases = ["", "files/livepred-optimized/", "livepred-optimized/"];
  for (const f of ["app.js", "qol.js", "native-bridge.js", "local-model.js",
                   "learning.js", "updater.js"]) {
    const found = bases.map((b) => b + f).find((x) => fs.existsSync(path.join(ROOT, x)));
    if (!found) continue;
    const r = await run("node", ["--check", found]);
    results.push({name: "node --check " + f, ok: r.ok, detail: r.out.trim().slice(0, 300)});
  }
  for (const t of ["hidden_files/test-v68-updater-always.js",
                   "hidden_files/test-v68-systemic.js",
                   "hidden_files/test-v68-exit-readiness-devlink.js"]) {
    if (!fs.existsSync(path.join(ROOT, t))) continue;
    const r = await run("node", [t]);
    results.push({name: path.basename(t), ok: r.ok,
      detail: r.out.trim().split("\n").slice(-3).join(" | ").slice(0, 500)});
  }
  return {results, ...info};
}
function writeLatest(diag, info, mm) {
  const dir = path.join(ROOT, "dev-link");
  fs.writeFileSync(path.join(dir, "latest-diagnostic.json"),
    JSON.stringify({...diag, repo: info, mismatch: mm}, null, 2));
  const v = diag.readiness && diag.readiness.verdicts;
  const wd = Array.isArray(diag.watchdog) ? diag.watchdog.slice(-10) : [];
  const md = ["# Livepred latest diagnostic", "",
    "- Received: " + new Date().toISOString(),
    `- App: v${diag.appVersion || "?"} · web ${diag.web || "?"} · cache ${diag.webCache || "?"}`,
    `- Repo: ${info.branch} @ ${info.commit} · ${info.dirtyFiles} dirty file(s)`,
    "- Version: " + mm.note, "",
    "## Readiness verdicts",
    v ? `- Paper: ${v.paper.ready ? "READY" : "BLOCKED — " + v.paper.blockers.join("; ")}` : "- (no readiness cached)",
    v ? `- Overnight: ${v.overnight.ready ? "READY" : "NO — blockers: " + v.overnight.blockers.join(", ")}` : "",
    v ? `- Real money: ${v.real.ready ? "READY" : "BLOCKED — " + v.real.blockers.join("; ")}` : "",
    "", "## Recent watchdog issues",
    ...(wd.length ? wd.map((x) => `- [${x.sev || "?"}] ${x.msg || x.id || ""}`) : ["- none cached"]),
    "", "## Full report", "```", String(diag.report || "(none)").slice(0, 6000), "```", ""]
    .join("\n");
  fs.writeFileSync(path.join(dir, "LATEST.md"), md);
  fs.writeFileSync(path.join(dir, "CLAUDE-PROMPT.md"),
    "Read dev-link/LATEST.md and dev-link/latest-diagnostic.json. " +
    "Inspect the relevant Livepred code, run the allowlisted checks/tests, " +
    "and propose or fix the bugs you find. Never read .env or any API keys, " +
    "Kalshi/Groq secrets, or private keys. Do not arm real money or place orders.\n");
}
const originOk = (o) => !o || /^https:\/\/(localhost|livepred\.gokublueslayerio\.workers\.dev|xan211\.github\.io)$/.test(o) ||
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) ||
  /^https:\/\/[a-z0-9-]+\.app\.github\.dev$/.test(o);
const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const cors = originOk(origin) ? {"Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Headers": "Content-Type, x-devlink-token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"} : {};
  const send = (code, obj) => { res.writeHead(code,
    {"Content-Type": "application/json", ...cors}); res.end(JSON.stringify(obj)); };
  if (req.method === "OPTIONS") return send(204, {});
  if (!originOk(origin)) return send(403, {error: "origin not allowed"});
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health") return send(200, {ok: true, app: "Livepred Dev Link"});
  if (req.headers["x-devlink-token"] !== TOKEN)
    return send(401, {error: "pairing code rejected — copy it exactly from the Codespace terminal"});
  let body = {};
  if (req.method === "POST") {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 1 << 20) return send(413, {error: "too large"}); chunks.push(c); }
    try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); }
    catch (e) { return send(400, {error: "invalid JSON"}); }
  }
  body = scrub(body);
  try {
    if (url.pathname === "/pair" || url.pathname === "/status") {
      const info = await repoInfo();
      return send(200, {ok: true, ...info,
        mismatch: mismatch(body, info.repo)});
    }
    if (url.pathname === "/diagnostic") {
      const info = await repoInfo();
      const mm = mismatch(body, info.repo);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      fs.writeFileSync(path.join(INBOX, stamp + ".json"),
        JSON.stringify(body, null, 2));
      writeLatest(body, info, mm);
      console.log("diagnostic received", stamp, mm.note);
      return send(200, {ok: true, saved: stamp, mismatch: mm});
    }
    if (url.pathname === "/question") {
      const dir = path.join(ROOT, "dev-link");
      fs.mkdirSync(dir, {recursive: true});
      if (body.diagnostic) {
        const info = await repoInfo();
        writeLatest(body.diagnostic, info, mismatch(body.diagnostic, info.repo));
      }
      fs.writeFileSync(path.join(dir, "question.md"),
        "# Question from Livepred app\n\n" + String(body.question || "") + "\n");
      fs.writeFileSync(path.join(dir, "CLAUDE-PROMPT.md"),
        String(body.prompt || "") + "\n");
      try { fs.unlinkSync(path.join(dir, "response.md")); } catch (e) {}
      console.log("question received — prompt Claude Code, answer in dev-link/response.md");
      return send(200, {ok: true, waiting: true});
    }
    if (url.pathname === "/response") {
      try {
        const text = fs.readFileSync(path.join(ROOT, "dev-link", "response.md"), "utf8");
        return send(200, {ok: true, response: text.slice(0, 20000)});
      } catch (e) { return send(200, {ok: true, waiting: true, response: null}); }
    }
    if (url.pathname === "/check") return send(200, {ok: true, ...(await allowlistedChecks())});
    return send(404, {error: "unknown endpoint"});
  } catch (e) { return send(500, {error: String(e && e.message || e)}); }
});
server.listen(PORT, () => {
  console.log("Livepred Dev Link listening on port " + PORT);
  console.log("Pairing code: " + TOKEN);
  console.log("Forward port " + PORT + " in Codespaces, then paste the forwarded");
  console.log("HTTPS URL + pairing code into Livepred Settings -> Developer -> Dev Link.");
});
