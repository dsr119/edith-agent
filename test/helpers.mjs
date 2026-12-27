// Test doubles: a real SQLite database standing in for Cloudflare D1 (so the
// SQL itself is tested), plus fakes for the shop function, ntfy and OpenClaw.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = readFileSync(new URL("../d1/schema.sql", import.meta.url), "utf8");

export function testConfig(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), "edith-"));
  const base = {
    home,
    path: join(home, "config.json"),
    proshop: { url: "https://shop.test/fn", secret: "shop-pass", location: "Valley" },
    shopDb: { url: "https://shopdb.test" },
    d1: { accountId: "acct", databaseId: "db", apiToken: "cf-token" },
    alerts: { details: true },
    mail: { accounts: [], apiKey: "k", model: "claude-haiku-5-5", quiet: ["22:00", "07:00"] },
    ntfy: { server: "https://ntfy.test", topic: "edith-topic" },
    bridge: { port: 0, host: "127.0.0.1", gatewayUrl: "https://gateway.test/v1/chat/completions", gatewayToken: "gw", glassesToken: "glasses", deadlineMs: 200, giveUpMs: 5000, maxChars: 400, shopFastPath: false },
  };
  for (const [k, v] of Object.entries(overrides)) base[k] = typeof v === "object" && !Array.isArray(v) ? { ...base[k], ...v } : v;
  return base;
}

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

// routes: { shop(body, headers), shopDb(body, headers, url), gateway(body, headers), ntfy(body, headers, url) } -> Response | object
export function fakeWorld(routes = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const calls = [];
  let d1Down = false;
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const headers = init.headers || {};
    const body = init.body;
    calls.push({ url: u, headers, body });
    if (u.startsWith("https://api.cloudflare.com/")) {
      if (d1Down) return json(500, { success: false, errors: [{ message: "D1 is down" }] });
      if (headers.Authorization !== "Bearer cf-token") return json(403, { success: false, errors: [{ message: "bad token" }] });
      const { sql, params } = JSON.parse(body);
      try {
        const stmt = db.prepare(sql);
        const isRead = /^\s*select/i.test(sql) || /returning/i.test(sql);
        const results = isRead ? stmt.all(...params) : (stmt.run(...params), []);
        return json(200, { success: true, errors: [], result: [{ results: results.map((r) => ({ ...r })), success: true, meta: {} }] });
      } catch (err) {
        return json(400, { success: false, errors: [{ message: err.message }] });
      }
    }
    const route = u.startsWith("https://shop.test") ? routes.shop
      : u.startsWith("https://shopdb.test") ? routes.shopDb
      : u.startsWith("https://gateway.test") ? routes.gateway
      : u.startsWith("https://ntfy.test") ? routes.ntfy
      : null;
    if (!route) return json(404, { error: `no fake for ${u}` });
    const parsed = (() => { try { return JSON.parse(body); } catch { return body; } })();
    const out = await route(parsed, headers, u);
    return out instanceof Response ? out : json(200, out ?? {});
  };
  return {
    fetchFn,
    db,
    calls,
    setD1Down: (v) => { d1Down = v; },
    auditRows: () => db.prepare("SELECT * FROM audit_log ORDER BY id").all(),
    callsTo: (prefix) => calls.filter((c) => c.url.startsWith(prefix)),
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
