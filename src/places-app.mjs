// The glasses app's side of places (places.mjs, reminders.mjs), with the
// glasses code like the rest of /app:
//
//   GET  /app/places          places, their Shortcut links, and the reminders as words
//   POST /app/places/save     { name, lat, lon, accuracy, age } "save where I am now as ..."
//   POST /app/where           { lat, lon, accuracy, age, moving } where the phone is, about once a minute
//   GET  /app/reminders       what went off in the last day and hasn't been dealt with
//   POST /app/reminders/seen  { id }
//
// A body here can hold an exact spot, so a failure is logged with its path and
// error only.
import { audit } from "./audit.mjs";
import { hasSpot, links, readState, savePlaceHere } from "./places.mjs";
import { describe, markSeen, recentItems, reportFix, runJobs } from "./reminders.mjs";

const PATHS = ["/app/places", "/app/places/save", "/app/where", "/app/reminders", "/app/reminders/seen"];

/** { status, json, later } for a places path, or null for anything else. `later` is the work it set off (for tests). */
export async function handlePlaces({ config, method, path, body, host, fetchFn = fetch, deps = {} }) {
  if (!PATHS.includes(path)) return null;
  try {
    if (method === "GET" && path === "/app/places") {
      const urls = await links(config, host);
      const state = readState(config);
      return {
        status: 200,
        json: {
          places: state.places.map((p) => ({ id: p.id, name: p.name, saved: hasSpot(p), shortcut: p.shortcut, links: urls.find((u) => u.id === p.id) })),
          rules: state.rules.filter((r) => !r.doneAt).map((r) => ({ id: r.id, paused: r.paused,
            text: describe(r, state.places.find((p) => p.id === r.placeId)?.name || "a deleted place") })),
        },
      };
    }
    if (method === "POST" && path === "/app/places/save") {
      if (!String(body?.name || "").trim()) return { status: 400, json: { error: "Give the place a name" } };
      return { status: 200, json: { ok: true, say: await savePlaceHere(config, { name: body.name, fix: body }) } };
    }
    if (method === "POST" && path === "/app/where") {
      const { ran } = await reportFix(config, body || {});
      const later = ran ? runJobs(config, { fetchFn, ...deps }).catch(() => {}) : Promise.resolve();
      return { status: 200, json: { ok: true, ran }, later };
    }
    if (method === "GET" && path === "/app/reminders") {
      return { status: 200, json: { items: recentItems(readState(config)) } };
    }
    if (method === "POST" && path === "/app/reminders/seen") {
      if (!Number.isInteger(Number(body?.id))) return { status: 400, json: { error: "Send { id }" } };
      return { status: 200, json: await markSeen(config, body.id) };
    }
    return { status: 405, json: { error: "Wrong method" } };
  } catch (err) {
    await audit(config, { source: "places-app", kind: "error", name: `${method} ${path}`, ok: false, error: err.message }, fetchFn).catch(() => {});
    return { status: err.status || 502, json: { error: err.message } };
  }
}
