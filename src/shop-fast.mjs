// The shop fast path: a shop request from the glasses goes straight to the
// shop's EDITH function instead of through OpenClaw (which would make two
// model calls around that same shop call). OpenClaw still has to know what
// happened, so each shop turn waits in ~/.edith/glasses-turns.json and goes
// ahead of Doug's next words to OpenClaw, once, as context only.
//
//   { last: { by, reply, done, at, doug }, unseen: [{ at, doug, shop, done, unconfirmed }] }
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askShop, clearSession, pendingShop } from "./shop.mjs";
import { routeShop } from "./shop-route.mjs";

const KEEP = 12;
const KEEP_MS = 30 * 60 * 1000;
export const UNCONFIRMED_SAY = "The shop didn't confirm that, so check before asking again.";

const file = (config) => join(config.home, "glasses-turns.json");

export function loadTurns(config, now = Date.now()) {
  let saved = {};
  try { saved = JSON.parse(readFileSync(file(config), "utf8")) || {}; } catch { /* none yet */ }
  const unseen = (Array.isArray(saved.unseen) ? saved.unseen : []).filter((t) => now - t.at < KEEP_MS).slice(-KEEP);
  return { last: saved.last || null, unseen };
}

function saveTurns(config, turns) {
  mkdirSync(config.home, { recursive: true });
  const tmp = `${file(config)}.tmp`;
  writeFileSync(tmp, JSON.stringify(turns), { mode: 0o600 });
  renameSync(tmp, file(config));
}

/** After a shop turn: remember it for OpenClaw, and that the shop answered last. */
export function recordShopTurn(config, { doug, shop, done, unconfirmed = false }, now = Date.now()) {
  const turns = loadTurns(config, now);
  turns.unseen = [...turns.unseen, { at: now, doug, shop, done, unconfirmed }].slice(-KEEP);
  turns.last = { by: "shop", reply: shop, done, at: now, doug };
  saveTurns(config, turns);
}

/** After OpenClaw answered: it has seen the turns it was given, and answered last. */
export function recordOpenClawTurn(config, { doug, reply, seen = [] }, now = Date.now()) {
  const turns = loadTurns(config, now);
  const gone = new Set(seen.map((t) => t.at));
  turns.unseen = turns.unseen.filter((t) => !gone.has(t.at));
  turns.last = { by: "openclaw", reply, done: !/\?\s*$/.test(String(reply || "")), at: now, doug };
  saveTurns(config, turns);
}

/** The words OpenClaw gets when the shop handled things it hasn't seen. */
export function withShopContext(words, unseen) {
  if (!unseen.length) return words;
  const lines = unseen.map((t) => `Doug: ${t.doug} / Shop: ${t.shop}${t.unconfirmed ? " (UNCONFIRMED: may have been made; check first)" : ""}`);
  return `[Context only. The shop already handled this; don't do any of it again.\n${lines.join("\n")}]\nDoug now says: ${words}`;
}

/** Puts the context ahead of ONLY the last user message. */
export function prefixLastUser(messages, unseen) {
  if (!unseen.length || !Array.isArray(messages)) return messages;
  const i = messages.map((m) => m?.role).lastIndexOf("user");
  if (i < 0) return messages;
  const c = messages[i].content;
  const words = typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join(" ") : "";
  const copy = messages.slice();
  copy[i] = { ...messages[i], content: withShopContext(words, unseen) };
  return copy;
}

export function routeFor(config, text, { busy = false, now = Date.now() } = {}) {
  if (config.bridge.shopFastPath === false) return { to: "openclaw", why: "fast path off", fresh: false, resume: false };
  const { last, unseen } = loadTurns(config, now);
  const recentText = [last?.doug, last?.reply, ...unseen.flatMap((t) => [t.doug, t.shop])].filter(Boolean).join(" ");
  return routeShop(text, { last, pending: pendingShop(config, "main", now), recentText, busy, now });
}

// "Not for me" from the shop, with a trace that shows it did nothing: OpenClaw may take it.
const didNothing = (r) => r.quiet && Array.isArray(r.trace) && !r.trace.some((line) => !/^time:/.test(String(line)));

// One shop turn at a time: two at once would both read the same saved question.
let chain = Promise.resolve();

/**
 * Asks the shop. -> { say, done, unconfirmed, passToOpenClaw, ms, trace }.
 * Once the shop has been asked, the answer is the shop's: never OpenClaw's,
 * except a quiet "not for me" in which nothing ran.
 */
export function shopTurn(config, { text, location, route }, fetchFn = fetch) {
  const run = chain.then(async () => {
    const started = Date.now();
    try {
      const r = await askShop(config, { text, location, fresh: route.fresh, resume: route.resume,
        timeoutMs: Math.min(config.bridge.giveUpMs || 60000, 60000) }, fetchFn);
      if (didNothing(r)) return { passToOpenClaw: true, ms: Date.now() - started, trace: r.trace };
      recordShopTurn(config, { doug: text, shop: r.say, done: r.done });
      return { say: r.say, done: r.done, unconfirmed: false, ms: Date.now() - started, trace: r.trace };
    } catch (err) {
      if (err.unconfirmed) {
        clearSession(config, "main");
        recordShopTurn(config, { doug: text, shop: UNCONFIRMED_SAY, done: true, unconfirmed: true });
        return { say: UNCONFIRMED_SAY, done: true, unconfirmed: true, error: err.message, ms: Date.now() - started };
      }
      const say = `Sorry, the shop couldn't do that: ${err.message}`;
      recordShopTurn(config, { doug: text, shop: say, done: true });
      return { say, done: true, unconfirmed: false, error: err.message, ms: Date.now() - started };
    }
  });
  chain = run.catch(() => {});
  return run;
}
