// The small API the EDITH glasses app (ProShopAppV1C/g2) calls through the
// bridge, over Tailscale, with the same glasses code as "Hey Even":
//
//   GET  /app/todos         open to-dos, plus ones finished today
//   POST /app/todos/done    { id, done } ticks one off (or back on)
//   POST /app/listen        { audio } 16 kHz mono 16-bit PCM, base64 -> { heard }
//   POST /app/ask           { text, location } -> { say, done }, from OpenClaw
//   GET  /app/screen        the screen EDITH asked for in the last minute
//   GET  /app/hub?lat=&lon= the hub's home screen: API credits left, weather, open to-dos
//
// The app runs in the Even app's web view, so answers carry CORS headers
// (the bridge adds them) and writes are audited as source "todo-app".
import { audit } from "./audit.mjs";
import { query } from "./d1.mjs";
import { updateTodo } from "./todo.mjs";
import { currentScreen } from "./screen.mjs";
import { transcribe } from "./listen.mjs";
import { hubInfo } from "./hub.mjs";

const nyDate = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export function appTodo(r) {
  let tags = [];
  try { tags = JSON.parse(r.tags || "[]"); } catch { /* keep [] */ }
  return {
    id: Number(r.id), uid: r.uid, title: r.title, notes: r.notes || "", due: r.due || null,
    time: r.time_of_day || null, important: Boolean(Number(r.important)), tags,
    project: r.project || null, done: Boolean(Number(r.done)),
  };
}

export async function appTodos(config, fetchFn = fetch, now = new Date()) {
  // Done today counts by the New York day; completed_at is UTC, so compare
  // against the start of today in UTC terms (a few hours of slack is fine).
  const since = new Date(Date.parse(`${nyDate(now)}T00:00:00-05:00`)).toISOString();
  const { rows } = await query(config,
    `SELECT t.id, t.uid, t.title, t.notes, t.due, t.time_of_day, t.important, t.tags, t.done, p.title AS project
       FROM todos t LEFT JOIN projects p ON p.uid = t.project_uid
      WHERE t.deleted_at IS NULL AND (t.done = 0 OR t.completed_at >= ?)
      ORDER BY t.done ASC, t.important DESC, t.due IS NULL, t.due ASC, t.id ASC LIMIT 200`, [since], fetchFn);
  return rows.map(appTodo);
}

// Returns { status, json } for an /app path, or null for anything else.
export async function handleApp({ config, method, path, query = new URLSearchParams(), body, fetchFn = fetch, askAgent, listen = transcribe }) {
  if (!path.startsWith("/app/")) return null;
  const started = Date.now();
  try {
    if (method === "GET" && path === "/app/todos") {
      return { status: 200, json: { todos: await appTodos(config, fetchFn), at: new Date().toISOString() } };
    }
    if (method === "GET" && path === "/app/hub") {
      return { status: 200, json: await hubInfo(config, { lat: query.get("lat"), lon: query.get("lon") }, fetchFn) };
    }
    if (method === "GET" && path === "/app/screen") {
      return { status: 200, json: currentScreen(config) };
    }
    if (method === "POST" && path === "/app/todos/done") {
      const id = Number(body?.id);
      if (!Number.isInteger(id) || id <= 0) return { status: 400, json: { error: "Send { id, done }" } };
      const done = body.done !== false;
      const row = await updateTodo(config, id, { done }, fetchFn);
      await audit(config, { source: "todo-app", kind: "tool", name: done ? "todo done" : "todo undo",
        input: { id }, output: `#${row.id}: ${row.title}`, ms: Date.now() - started }, fetchFn);
      return { status: 200, json: { ok: true, todo: { id: Number(row.id), title: row.title, done: Boolean(Number(row.done)) } } };
    }
    if (method === "POST" && path === "/app/listen") {
      if (typeof body?.audio !== "string" || !body.audio) return { status: 400, json: { error: "Send { audio }" } };
      return { status: 200, json: { heard: await listen(config, Buffer.from(body.audio, "base64")) } };
    }
    if (method === "POST" && path === "/app/ask") {
      const text = String(body?.text || "").trim();
      if (!text) return { status: 400, json: { error: "Send { text }" } };
      const messages = [{ role: "user", content: text }];
      if (["Valley", "South Side"].includes(body.location)) {
        messages.unshift({ role: "system", content: `For shop requests that don't name a house, use ${body.location}.` });
      }
      const say = await askAgent(messages);
      // A reply that ends in a question is waiting for an answer.
      return { status: 200, json: { say, done: !/\?\s*$/.test(say) } };
    }
    return { status: 404, json: { error: "No such app endpoint" } };
  } catch (err) {
    await audit(config, { source: "todo-app", kind: "error", name: `${method} ${path}`, input: body?.audio ? { audio: `${body.audio.length} characters` } : body ?? null,
      ok: false, error: err.message, ms: Date.now() - started }, fetchFn).catch(() => {});
    return { status: /^No to-do/.test(err.message) ? 404 : 502, json: { error: err.message } };
  }
}
