// ProShop goes through the existing EDITH function in ProShopAppV1C
// (Supabase alexa-work-order). It already knows appointments, orders, work
// orders, spec sheets and Square invoices, holds every shop key, and asks for
// a spoken yes before deletes. So nothing in the shop repo changes and no shop
// keys live on the Mac: only its password (ALEXA_SHARED_SECRET).
//
// A request can take a few back-and-forth turns ("Which Mike?"). The function
// hands back a `state` string each turn; it is kept in ~/.edith/sessions
// until the conversation is done.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PLACES = ["Valley", "South Side"];
const SESSION_TTL_MS = 10 * 60 * 1000; // a half-finished question goes stale after 10 minutes

const sessionFile = (config, session) =>
  join(config.home, "sessions", `${String(session || "main").replace(/[^\w-]/g, "_")}.json`);

function loadState(config, session, now) {
  try {
    const saved = JSON.parse(readFileSync(sessionFile(config, session), "utf8"));
    if (now - saved.savedAt > SESSION_TTL_MS) return "";
    return saved.state || "";
  } catch {
    return "";
  }
}

function saveState(config, session, state, now) {
  mkdirSync(join(config.home, "sessions"), { recursive: true });
  writeFileSync(sessionFile(config, session), JSON.stringify({ state, savedAt: now }));
}

export function clearSession(config, session) {
  rmSync(sessionFile(config, session), { force: true });
}

export function pickPlace(location, config) {
  const want = String(location || config.proshop.location || "Valley").toLowerCase().replace(/[^a-z]/g, "");
  return PLACES.find((p) => p.toLowerCase().replace(/[^a-z]/g, "") === want) || "Valley";
}

// Returns { say, done }. `fresh` drops any half-finished conversation first.
export async function askShop(config, { text, session = "main", location, fresh = false }, fetchFn = fetch, now = Date.now()) {
  if (!config.proshop.secret) throw new Error("ProShop password isn't set (proshop.secret in ~/.edith/config.json)");
  if (!String(text || "").trim()) throw new Error("Nothing to ask the shop");
  if (fresh) clearSession(config, session);
  const state = loadState(config, session, now);
  const res = await fetchFn(config.proshop.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-alexa-secret": config.proshop.secret },
    body: JSON.stringify({ text, state, location: pickPlace(location, config) }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `ProShop said ${res.status}`);
  if (out.done) clearSession(config, session);
  else if (out.state) saveState(config, session, out.state, now);
  return { say: out.say || (out.done ? "The shop gave no details, so nothing is confirmed." : "Go on?"), done: Boolean(out.done), trace: out.trace };
}
