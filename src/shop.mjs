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

const RESUME_MS = 5 * 60 * 1000;       // "change that one" carries on a finished conversation this long
const PING_EVERY_MS = 60 * 1000;

const sessionName = (session) => String(session || "main").replace(/[^\w-]/g, "_");
const sessionFile = (config, session) => join(config.home, "sessions", `${sessionName(session)}.json`);
const lastFile = (config, session) => join(config.home, "sessions", `${sessionName(session)}.last.json`);

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

function loadState(config, session, now) {
  const saved = readJson(sessionFile(config, session));
  if (!saved || now - saved.savedAt > SESSION_TTL_MS) return "";
  return saved.state || "";
}

function saveState(config, session, state, now, asked) {
  mkdirSync(join(config.home, "sessions"), { recursive: true });
  writeFileSync(sessionFile(config, session), JSON.stringify({ state, savedAt: now, ...(asked ? { asked } : {}) }));
}

export function clearSession(config, session) {
  rmSync(sessionFile(config, session), { force: true });
}

/** The question the shop is waiting on: { asked, savedAt }, or null. */
export function pendingShop(config, session = "main", now = Date.now()) {
  const saved = readJson(sessionFile(config, session));
  if (!saved?.state || now - saved.savedAt > SESSION_TTL_MS) return null;
  return { asked: saved.asked || "", savedAt: saved.savedAt };
}

export function pickPlace(location, config) {
  const want = String(location || config.proshop.location || "Valley").toLowerCase().replace(/[^a-z]/g, "");
  return PLACES.find((p) => p.toLowerCase().replace(/[^a-z]/g, "") === want) || "Valley";
}

// unconfirmed: the shop may have done it without saying so (timeout, dropped
// connection, 5xx, unreadable answer). Never ask again blindly: it could book twice.
function shopError(message, unconfirmed) {
  const err = new Error(message);
  err.unconfirmed = unconfirmed;
  return err;
}

// "Tuesday" said on a Sunday means the one coming, but the shop once looked up
// the Tuesday before. So the date goes along: "... (Tuesday means 2026-12-29)".
// "last", "next" and "this past" are left for the shop to work out, and so is
// today's own name.
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
export function withDates(text, now = Date.now()) {
  const today = new Date(now).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const noon = Date.parse(`${today}T12:00:00Z`);
  const dow = new Date(noon).getUTCDay();
  const hints = new Map();
  for (const m of String(text).matchAll(/\b(?:(last|next|past|previous)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?:['’]?s)?\b/gi)) {
    const ahead = (WEEKDAYS.indexOf(m[2].toLowerCase()) - dow + 7) % 7;
    if (m[1] || !ahead) continue;
    const name = m[2][0].toUpperCase() + m[2].slice(1).toLowerCase();
    hints.set(name, new Date(noon + ahead * 86400000).toISOString().slice(0, 10));
  }
  return hints.size ? `${text} (${[...hints].map(([n, d]) => `${n} means ${d}`).join(", ")})` : text;
}

/**
 * Returns { say, done, quiet, trace }. `fresh` drops any half-finished
 * conversation first; `resume` carries on one that finished in the last
 * 5 minutes (so "change that one" works); `timeoutMs` gives up waiting.
 */
export async function askShop(config, { text, session = "main", location, fresh = false, resume = false, timeoutMs = 0 }, fetchFn = fetch, now = Date.now()) {
  if (!config.proshop.secret) throw shopError("ProShop password isn't set (proshop.secret in ~/.edith/config.json)", false);
  if (!String(text || "").trim()) throw shopError("Nothing to ask the shop", false);
  if (fresh) clearSession(config, session);
  let state = loadState(config, session, now);
  let resuming = false;
  if (!state && resume) {
    const last = readJson(lastFile(config, session));
    if (last?.state && now - last.savedAt < RESUME_MS) { state = last.state; resuming = true; }
  }
  let res;
  try {
    res = await fetchFn(config.proshop.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-alexa-secret": config.proshop.secret },
      body: JSON.stringify({ text: withDates(text, now), state, location: pickPlace(location, config), ...(resuming ? { resume: true } : {}) }),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (err) {
    throw shopError(err.name === "TimeoutError" ? "The shop took too long to answer" : `Couldn't reach the shop: ${err.message}`, true);
  }
  let out;
  try { out = await res.json(); } catch { out = null; }
  if (!res.ok) throw shopError(out?.error || `ProShop said ${res.status}`, res.status >= 500);
  if (!out || typeof out !== "object") throw shopError("The shop's answer couldn't be read", true);
  const say = out.say || (out.done ? "The shop gave no details, so nothing is confirmed." : "Go on?");
  if (out.done) {
    clearSession(config, session);
    if (out.state) {
      mkdirSync(join(config.home, "sessions"), { recursive: true });
      writeFileSync(lastFile(config, session), JSON.stringify({ state: out.state, savedAt: now }));
    }
  } else if (out.state) saveState(config, session, out.state, now, say);
  return { say, done: Boolean(out.done), quiet: Boolean(out.quiet), trace: out.trace };
}

// Wakes the shop function (and its ball catalog) while Doug is still talking.
let lastPing = 0;
export function pingShop(config, fetchFn = fetch, now = Date.now()) {
  if (!config.proshop.secret || now - lastPing < PING_EVERY_MS) return false;
  lastPing = now;
  Promise.resolve().then(() => fetchFn(config.proshop.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-alexa-secret": config.proshop.secret },
    body: JSON.stringify({ ping: true }),
    signal: AbortSignal.timeout(10_000),
  })).catch(() => {});
  return true;
}
export const resetShopPing = () => { lastPing = 0; };
