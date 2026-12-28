// Places Doug names ("Main building"), and working out when he gets to one or
// leaves it. Two things report it:
//
// - An iPhone Shortcut (Arrive / Leave automation) opens a link on the bridge.
//   The iPhone holds the circle, so a place can be only a name. Works with
//   EDITH closed.
// - The glasses app, while it's open and Doug turned Places on, posts where the
//   phone is about once a minute. For that a place needs a saved spot.
//
// Everything lives in ~/.edith/places.json: the places, whether he's there, the
// reminders and their unfinished jobs (reminders.mjs), so "he arrived", "the
// reminder is used" and "there is work to do" are saved in one step. Only the
// newest spot is kept, never a history, and no coordinate is ever printed or
// logged.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const MIN = 60_000;
export const HOUR = 60 * MIN;

const RADIUS = 150;
const EDGE_M = 75;               // this far past the circle before it counts as out
const FAR_M = 1000;              // one look is enough when he's this far away
const SECOND_LOOK_MS = 45_000;
const DRIFT_MS = 5 * MIN;        // out and back faster than this is GPS drift
const SECOND_LOOK_BEFORE_MS = 5 * MIN;   // a second look later than this starts over
const STALE_LEAVE_MS = 4 * HOUR;
const BACK_AGAIN_MS = 6 * HOUR;  // not seen for this long, then there: he came back
const TRUST_SHORTCUT_MS = 30 * MIN;

const file = (config) => join(config.home, "places.json");
const iso = (ms) => new Date(ms).toISOString();
const ms = (s) => (s ? Date.parse(s) : 0);
const nyDay = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

const fresh = () => ({
  v: 1, next: { place: 1, rule: 1, job: 1 }, code: "", last: null,
  places: [], here: {}, rules: [], jobs: [], tickets: { since: null, first: null, reported: {} },
});

/** The saved state. A file that can't be read throws: it's never replaced by an empty one. */
export function readState(config) {
  let raw;
  try { raw = readFileSync(file(config), "utf8"); }
  catch (err) { if (err.code === "ENOENT") return fresh(); throw err; }
  try { return { ...fresh(), ...JSON.parse(raw) }; }
  catch { throw new Error("~/.edith/places.json is damaged, so I left it alone. It needs fixing by hand"); }
}

const LOCK_WAIT_MS = 5000;
const sleep = (n) => new Promise((r) => setTimeout(r, n));

// The bridge and the CLI take turns through a lock in an (otherwise empty)
// SQLite file: when a process dies, the system lets go of its lock at once, so
// there's never a stale one to clean up.
async function lock(config) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(config.home, "places.lock"));
  for (const until = Date.now() + LOCK_WAIT_MS; ;) {
    try { db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); return db; }
    catch (err) {
      const busy = /locked|busy/i.test(err.message);
      if (!busy || Date.now() > until) { db.close(); throw busy ? Object.assign(new Error("EDITH is busy. Try again."), { status: 503 }) : err; }
    }
    await sleep(10 + Math.random() * 20);
  }
}

// Written fully to the disk before it takes the old one's place, so a power cut can't leave it empty.
function save(config, state) {
  const tmp = `${file(config)}.new`;
  const fd = openSync(tmp, "w", 0o600);
  try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file(config));
}

/** Runs change(state), which must not wait for anything, and saves. The bridge and the CLI take turns. */
export async function withState(config, change) {
  mkdirSync(config.home, { recursive: true });
  const held = await lock(config);
  try {
    const state = readState(config);
    const out = change(state);
    save(config, state);
    return out;
  } finally { held.close(); }
}

// ---------------------------------------------------------------------------
// Naming places
// ---------------------------------------------------------------------------

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^the /, "");
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 40);
const namesOf = (p) => [p.name, ...p.aliases].map(norm);

function match(state, words) {
  const q = norm(words);
  if (!q) return [];
  const exact = state.places.filter((p) => namesOf(p).includes(q));
  return exact.length ? exact : state.places.filter((p) => namesOf(p).some((n) => n.includes(q)));
}

export function findPlace(state, words) {
  const hits = match(state, words);
  if (hits.length === 1) return hits[0];
  if (hits.length) throw new Error(`Which place: ${hits.map((p) => p.name).join(", ")}?`);
  const said = clean(words);
  if (!said) throw new Error("Which place?");
  const known = state.places.length ? `Places: ${state.places.map((p) => p.name).join(", ")}.` : "There are no places yet.";
  throw new Error(`I don't know "${said}". ${known} To add it: edith place add "${said}"`);
}

function radiusOf(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error("The radius is a number of meters, 100 to 1000");
  return Math.round(Math.min(1000, Math.max(100, n)));
}

const aliasList = (v) => (Array.isArray(v) ? v : String(v || "").split(",")).map(clean).filter(Boolean);

/** Two places can't answer to the same name. */
function checkFree(state, names, self = null) {
  for (const n of names) {
    if (!norm(n)) throw new Error("A place needs a name with letters or numbers");
    const other = state.places.find((p) => p !== self && namesOf(p).includes(norm(n)));
    if (other) throw new Error(`There is already a place called ${other.name}`);
  }
}

function newPlace(state, name, aliases, radius) {
  checkFree(state, [name, ...aliases]);
  const p = { id: state.next.place++, name, aliases, lat: null, lon: null, radius: radius ?? RADIUS, shortcut: { arrive: null, leave: null } };
  state.places.push(p);
  return p;
}

export async function addPlace(config, { name, aliases, radius } = {}) {
  return withState(config, (state) => `Added ${newPlace(state, clean(name), aliasList(aliases), radiusOf(radius)).name}.`);
}

const NO_FIX = `I don't know where you are right now. On your phone, open EDITH's settings and use Places, "Save where I am now".`;

/** Makes `name` the spot where the phone is; a new name becomes a new place. */
export async function savePlaceHere(config, { name, fix = null, radius } = {}, now = Date.now()) {
  return withState(config, (state) => {
    const spot = fix ? readFix(fix, now) : state.last && { ...state.last, at: ms(state.last.at) };
    if (fix && !spot) throw Object.assign(new Error("The phone doesn't have a fresh spot yet. Wait a moment, then try again."), { status: 400 });
    if (!spot || now - spot.at > 5 * MIN) throw Object.assign(new Error(NO_FIX), { status: 400 });
    if (spot.accuracy > 100) {
      throw Object.assign(new Error(`The phone isn't sure where you are (within ${Math.round(spot.accuracy)} meters). Go outside or wait a minute, then try again.`), { status: 400 });
    }
    const same = state.places.find((x) => namesOf(x).includes(norm(clean(name))));
    const p = same || newPlace(state, clean(name), [], null);
    Object.assign(p, { lat: spot.lat, lon: spot.lon, radius: radiusOf(radius) ?? p.radius });
    // He's there now, so nothing runs until he has left and come back.
    state.here[p.id] = { in: true, since: iso(now), seen: iso(now), by: "app", agreed: true, outSince: null };
    return `Saved. ${p.name} is where you are now, give or take ${p.radius} meters.`;
  });
}

export async function editPlace(config, words, { title, aliases, radius } = {}) {
  return withState(config, (state) => {
    const p = findPlace(state, words);
    if (title === undefined && aliases === undefined && radius === undefined) throw new Error("Nothing to change");
    const name = title === undefined ? p.name : clean(title);
    const also = aliases === undefined ? p.aliases : aliasList(aliases);
    checkFree(state, [name, ...also], p);
    Object.assign(p, { name, aliases: also, radius: radiusOf(radius) ?? p.radius });
    return `Updated ${p.name}.`;
  });
}

export async function removePlace(config, words) {
  return withState(config, (state) => {
    const p = findPlace(state, words);
    const used = state.rules.filter((r) => r.placeId === p.id && !r.doneAt).map((r) => `#${r.id}`);
    if (used.length) {
      const list = used.length > 1 ? `reminders ${used.slice(0, -1).join(", ")} and ${used.at(-1)}. Delete those first.` : `reminder ${used[0]}. Delete that first.`;
      throw new Error(`${p.name} has ${list}`);
    }
    state.places = state.places.filter((x) => x !== p);
    state.rules = state.rules.filter((r) => r.placeId !== p.id);
    delete state.here[p.id];
    return `Deleted ${p.name}.`;
  });
}

export const hasSpot = (p) => p.lat !== null && p.lon !== null;

export function speakPlaces(state) {
  if (!state.places.length) return "No places yet.";
  return state.places.map((p) => `${p.name}${p.aliases.length ? ` (also: ${p.aliases.join(", ")})` : ""}: ` +
    `${hasSpot(p) ? "spot saved" : "no spot saved"}, ${p.shortcut.arrive || p.shortcut.leave ? "iPhone Shortcut working" : "no iPhone Shortcut yet"}`).join("\n");
}

/**
 * The links Doug puts in his iPhone's Shortcuts. The code in them can only say
 * "arrived" or "left"; the glasses code, which opens his texts, stays out of
 * Shortcuts. Shown only on the phone's settings page.
 */
export async function links(config, host) {
  const { code, places } = await withState(config, (state) => {
    state.code ||= randomBytes(24).toString("hex");
    return state;
  });
  const own = config.bridge.host;
  const at = !own || own === "0.0.0.0" || own === "127.0.0.1" ? host || `127.0.0.1:${config.bridge.port}` : `${own}:${config.bridge.port}`;
  const url = (event, p) => `http://${at}/at/${code}/${event}/${p.id}`;
  return places.map((p) => ({ id: p.id, name: p.name, arrive: url("arrive", p), leave: url("leave", p) }));
}

// ---------------------------------------------------------------------------
// Is he there?
// ---------------------------------------------------------------------------

export function metres(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const number = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** What the phone sent ({ lat, lon, accuracy, age in seconds, moving }), or null when it's no use. */
function readFix(raw, now) {
  const lat = number(raw?.lat), lon = number(raw?.lon);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const age = Math.max(0, number(raw.age) ?? 0);
  if (age > 120) return null;
  return { lat, lon, accuracy: Math.max(0, number(raw.accuracy) ?? 100), at: now - age * 1000, moving: raw.moving === true };
}

/** Takes in where the phone is; returns what that means: [{ placeId, event, at }]. */
export function applyFix(state, raw, now = Date.now()) {
  const fix = readFix(raw, now);
  if (!fix || fix.accuracy > 200 || (state.last && fix.at < ms(state.last.at))) return [];
  const { accuracy, at } = fix;
  state.last = { lat: fix.lat, lon: fix.lon, accuracy, at: iso(at) };
  const events = [];
  for (const p of state.places) {
    if (!hasSpot(p)) continue;
    const d = metres(fix, p);
    const isIn = d <= p.radius && accuracy <= Math.max(p.radius, 150);
    const isOut = d - accuracy > p.radius + EDGE_M;
    const h = state.here[p.id];
    if (!isIn && !isOut) {                               // can't tell: change nothing
      if (h?.in && d <= p.radius) h.seen = iso(at);
      continue;
    }
    if (!h) {                                            // the first look only notes where he is
      state.here[p.id] = { in: isIn, since: iso(at), seen: iso(at), by: "app", outSince: null };
      continue;
    }
    // The iPhone's circle and this one differ, so right after it says "arrived"
    // the app may still see him outside (or the reverse). Until the app has seen
    // the same thing once, it leaves what a Shortcut reports to the Shortcut, and
    // speaks up about the rest only when it's plain.
    if (h.by === "shortcut" && !h.agreed) {
      if (h.in === isIn) h.agreed = true;
      else if (p.shortcut[isIn ? "arrive" : "leave"]) continue;
      else if (isIn ? at - ms(h.since) < TRUST_SHORTCUT_MS : d - accuracy <= FAR_M) continue;
    }
    if (isIn) {
      h.outSince = null;
      if (h.in) {
        // The app can't see him leave while it's closed. Without an iPhone
        // Shortcut for this, "there again hours later on another day" is the only sign.
        const back = !p.shortcut.arrive && !fix.moving && at - ms(h.seen) >= BACK_AGAIN_MS && nyDay(at) !== nyDay(ms(h.seen));
        h.seen = iso(at);
        if (back) { h.since = iso(at); events.push({ placeId: p.id, event: "arrive", at }); }
        continue;
      }
      if (fix.moving) continue;                          // driving past
      const away = at - ms(h.since);
      Object.assign(h, { in: true, since: iso(at), seen: iso(at), by: "app" });
      if (away >= DRIFT_MS) events.push({ placeId: p.id, event: "arrive", at });
    } else {
      if (!h.in) { h.seen = iso(at); continue; }
      const away = d - accuracy > FAR_M;
      const far = away && accuracy <= 50;
      if (!h.outSince || (!away && at - ms(h.outSince) > SECOND_LOOK_BEFORE_MS)) { h.outSince = iso(at); if (!far) continue; }
      else if (!far && at - ms(h.outSince) < SECOND_LOOK_MS) continue;
      const lastSeen = ms(h.seen);
      Object.assign(h, { in: false, since: h.outSince, seen: iso(at), by: "app", outSince: null });
      // Not seen there for hours (EDITH was closed, say): too late to call it leaving.
      if (at - lastSeen <= STALE_LEAVE_MS) events.push({ placeId: p.id, event: "leave", at });
    }
  }
  return events;
}

/** The iPhone's own Arrive or Leave. Always counts; a reminder's gap stops doubles. */
export function applyPing(state, placeId, event, now = Date.now()) {
  const p = state.places.find((x) => x.id === placeId);
  if (!p) throw Object.assign(new Error("EDITH doesn't know that place any more. Copy a new link from the app."), { status: 404 });
  p.shortcut[event] = iso(now);
  state.here[p.id] = { in: event === "arrive", since: iso(now), seen: iso(now), by: "shortcut", agreed: false, outSince: null };
  return [{ placeId, event, at: now }];
}
