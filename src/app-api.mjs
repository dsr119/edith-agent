// The small API the EDITH glasses app (ProShopAppV1C/g2) calls through the
// bridge, over Tailscale, with the same glasses code as "Hey Even":
//
//   GET  /app/todos         open to-dos, plus ones finished today
//   POST /app/todos/done    { id, done } ticks one off (or back on)
//   GET  /app/board         Punchlist's board: projects by column (backlog,
//                           todo, doing, done) with their tasks, plus the
//                           loose tasks (open, or finished today)
//   POST /app/projects/move { id, status } moves a card to another column
//   POST /app/listen        { audio, local?, turn? } 16 kHz mono 16-bit PCM, base64 -> { heard }
//   POST /app/ask           { text, location, turn? } -> { say, done }, from the shop or OpenClaw
//   POST /app/timing        { turn, held, listen, confirm, ask, speakStart, total } how long a turn took (ms), to bridge.log
//   POST /app/speak         { text } -> { audio } EDITH's words as AAC (m4a), base64, for the AirPod
//   GET  /app/screen        the screen EDITH asked for in the last minute
//   GET  /app/hub?lat=&lon= the hub's home screen: API credits left, weather, open to-dos
//   /app/texts...           the Texts app: conversations, reply ideas, sending (texts-app.mjs)
//   /app/mail               the Email app and Alerts: the last two days of sorted email (mail-app.mjs)
//   /app/places, /app/where, /app/reminders...  places and location reminders (places-app.mjs)
//   GET  /app/work[?fresh=1] Work Tickets: { connected, at, stale?, problem?, mine, queue } (work.mjs)
//   POST /app/work/check    { id, undo } checks a ticket off (or back on)
//   GET  /app/work/day?date=YYYY-MM-DD  what Doug did on tickets that New York day
//
// Work Tickets text never goes into the audit log: those calls audit the
// ticket number and the outcome only, errors included (handleWork).
//
// The app runs in the Even app's web view, so answers carry CORS headers
// (the bridge adds them) and writes are audited as source "todo-app".
import { audit, auditLater } from "./audit.mjs";
import { query, query as d1Query } from "./d1.mjs";
import { STATUSES, updateTodo } from "./todo.mjs";
import { currentScreen } from "./screen.mjs";
import { transcribe } from "./listen.mjs";
import { speak as sayAloud } from "./speak.mjs";
import { hubInfo } from "./hub.mjs";
import { appMail } from "./mail-app.mjs";
import { appWork, checkOff, safeError, workDay } from "./work.mjs";
import { appChat, appChats, appDraft, appSend, appSuggest } from "./texts-app.mjs";
import { pingShop } from "./shop.mjs";
import { bridgeLine, cleanTiming, validTurn } from "./timing.mjs";
import { handlePlaces } from "./places-app.mjs";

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

// The board as the glasses draw it. Done cards are the 20 most recently moved;
// a project's tasks come with it (finished ones too, as Punchlist shows them).
export async function appBoard(config, fetchFn = fetch, now = new Date()) {
  const [{ rows: projects }, { rows: tasks }, loose] = await Promise.all([
    query(config,
      `SELECT id, uid, title, notes, due, status, tags, sort_order FROM projects WHERE deleted_at IS NULL AND status <> 'done'
       UNION ALL
       SELECT * FROM (SELECT id, uid, title, notes, due, status, tags, sort_order FROM projects
         WHERE deleted_at IS NULL AND status = 'done' ORDER BY updated_at DESC LIMIT 20)`, [], fetchFn),
    query(config,
      `SELECT t.id, t.uid, t.title, t.notes, t.due, t.time_of_day, t.important, t.tags, t.done, t.project_uid, p.title AS project
         FROM todos t JOIN projects p ON p.uid = t.project_uid
        WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
        ORDER BY t.done ASC, t.important DESC, t.due IS NULL, t.due ASC, t.id ASC`, [], fetchFn),
    appTodos(config, fetchFn, now),
  ]);
  const order = (s) => STATUSES.indexOf(s);
  const cards = projects
    .sort((a, b) => order(a.status) - order(b.status) || Number(a.sort_order) - Number(b.sort_order) || Number(a.id) - Number(b.id))
    .map((p) => {
      let tags = [];
      try { tags = JSON.parse(p.tags || "[]"); } catch { /* keep [] */ }
      return { id: Number(p.id), uid: p.uid, title: p.title, notes: p.notes || "", due: p.due || null, status: p.status, tags,
        tasks: tasks.filter((t) => t.project_uid === p.uid).map(appTodo) };
    });
  // Loose tasks: the ones not in any project (Punchlist's task list).
  const inProject = new Set(tasks.map((t) => Number(t.id)));
  return { projects: cards, tasks: loose.filter((t) => !t.project && !inProject.has(t.id)) };
}

// Work Tickets, kept apart from the catch below, which audits the request body:
// nothing from a ticket may reach the audit log, only its number and the outcome.
async function handleWork({ config, method, path, query, body, fetchFn, work = {} }) {
  const started = Date.now();
  const id = Number.isInteger(Number(body?.id)) ? Number(body.id) : null;
  const note = (name, ok, output, error) => audit(config, { source: "work-app", kind: ok ? "tool" : "error", name,
    input: id === null ? null : { id }, output, ok, error, ms: Date.now() - started }, fetchFn).catch(() => {});
  const name = method === "POST" && path === "/app/work/check" ? (body?.undo ? "work uncheck" : "work check") : `${method} ${path}`;
  try {
    if (method === "GET" && path === "/app/work") {
      return { status: 200, json: await appWork(config, { fresh: query.get("fresh") === "1", ...work }) };
    }
    if (method === "GET" && path === "/app/work/day") {
      return { status: 200, json: await workDay(config, query.get("date") || undefined, new Date(), work) };
    }
    if (method === "POST" && path === "/app/work/check") {
      const out = await checkOff(config, { id: body?.id, undo: body?.undo === true });
      await note(name, true, "ok");
      return { status: 200, json: out };
    }
    return { status: 404, json: { error: "No such app endpoint" } };
  } catch (err) {
    await note(name, false, method === "POST" ? "failed" : null, safeError(err));
    return { status: err.status || 502, json: { error: safeError(err) === "unexpected error" ? "Work Tickets hit a problem on the Mac" : err.message } };
  }
}

// Returns { status, json } for an /app path, or null for anything else.
// listenLocal: always the Mac's own Whisper (see /app/listen).
export async function handleApp({ config, method, path, query = new URLSearchParams(), body, fetchFn = fetch, askAgent, listen = transcribe, listenLocal = transcribe,
  speak = sayAloud, texts = {}, work = {}, host }) {
  if (!path.startsWith("/app/")) return null;
  if (path === "/app/work" || path.startsWith("/app/work/")) return handleWork({ config, method, path, query, body, fetchFn, work });
  const placed = await handlePlaces({ config, method, path, body, host, fetchFn });
  if (placed) return placed;
  const started = Date.now();
  try {
    if (method === "GET" && path === "/app/todos") {
      return { status: 200, json: { todos: await appTodos(config, fetchFn), at: new Date().toISOString() } };
    }
    if (method === "GET" && path === "/app/board") {
      return { status: 200, json: { ...(await appBoard(config, fetchFn)), at: new Date().toISOString() } };
    }
    if (method === "POST" && path === "/app/projects/move") {
      const id = Number(body?.id);
      const status = String(body?.status || "");
      if (!Number.isInteger(id) || id <= 0 || !STATUSES.includes(status)) {
        return { status: 400, json: { error: `Send { id, status } with status one of ${STATUSES.join(", ")}` } };
      }
      // To the top of the new column, the way a drag in Punchlist lands.
      // (`query` here is the request's search params, hence d1Query.)
      const { rows } = await d1Query(config,
        `UPDATE projects SET status = ?1, updated_at = ?2,
           sort_order = (SELECT COALESCE(MIN(sort_order), 0) - 1 FROM projects WHERE status = ?1 AND deleted_at IS NULL)
         WHERE id = ?3 AND deleted_at IS NULL RETURNING id, title, status`,
        [status, new Date().toISOString(), id], fetchFn);
      if (!rows.length) throw new Error(`No to-do project #${id}`);
      const row = rows[0];
      auditLater(config, { source: "todo-app", kind: "tool", name: "project move",
        input: { id, status }, output: `#${row.id}: ${row.title} -> ${row.status}`, ms: Date.now() - started }, fetchFn);
      return { status: 200, json: { ok: true, project: { id: Number(row.id), title: row.title, status: row.status } } };
    }
    if (method === "GET" && path === "/app/hub") {
      return { status: 200, json: await hubInfo(config, { lat: query.get("lat"), lon: query.get("lon") }, fetchFn) };
    }
    if (method === "GET" && path === "/app/texts") {
      return { status: 200, json: { ...(await appChats(config, new Date(), { fetchFn })), at: new Date().toISOString() } };
    }
    if (method === "GET" && path === "/app/mail") {
      return { status: 200, json: appMail(config) };
    }
    if (method === "GET" && path === "/app/texts/chat") {
      return { status: 200, json: await appChat(config, query.get("id")) };
    }
    if (method === "POST" && path === "/app/texts/suggest") {
      return { status: 200, json: await appSuggest(config, body?.id, { ask: texts.ask }) };
    }
    if (method === "POST" && path === "/app/texts/draft") {
      return { status: 200, json: await appDraft(config, { id: body?.id, text: body?.text }) };
    }
    if (method === "POST" && path === "/app/texts/send") {
      const out = await appSend(config, { token: body?.token }, { send: texts.send });
      await audit(config, { source: "texts-app", kind: "tool", name: "text send",
        input: { to: out.name }, output: `Sent to ${out.name}: "${out.text}"`, ms: Date.now() - started }, fetchFn).catch(() => {});
      return { status: 200, json: out };
    }
    if (method === "GET" && path === "/app/screen") {
      return { status: 200, json: currentScreen(config) };
    }
    if (method === "POST" && path === "/app/todos/done") {
      const id = Number(body?.id);
      if (!Number.isInteger(id) || id <= 0) return { status: 400, json: { error: "Send { id, done }" } };
      const done = body.done !== false;
      const row = await updateTodo(config, id, { done }, fetchFn);
      auditLater(config, { source: "todo-app", kind: "tool", name: done ? "todo done" : "todo undo",
        input: { id }, output: `#${row.id}: ${row.title}`, ms: Date.now() - started }, fetchFn);
      return { status: 200, json: { ok: true, todo: { id: Number(row.id), title: row.title, done: Boolean(Number(row.done)) } } };
    }
    if (method === "POST" && path === "/app/listen") {
      if (typeof body?.audio !== "string" || !body.audio) return { status: 400, json: { error: "Send { audio }" } };
      // { local: true }: words about work tickets (spoken replies, if they come
      // back). IU19 was promised those are only ever transcribed by the Mac's own
      // Whisper, so they skip `listen` (which may be a faster cloud transcriber),
      // always use listenLocal, and don't wake the shop function.
      const local = body.local === true;
      if (!local && config.bridge.shopFastPath !== false) pingShop(config, fetchFn);
      const info = {};
      const heard = await (local ? listenLocal : listen)(config, Buffer.from(body.audio, "base64"), undefined, undefined, info);
      bridgeLine("stt", { turn: validTurn(body.turn), stt_ms: info.ms, via: info.via });
      return { status: 200, json: { heard } };
    }
    if (method === "POST" && path === "/app/speak") {
      const text = String(body?.text || "").trim();
      if (!text) return { status: 400, json: { error: "Send { text }" } };
      return { status: 200, json: { audio: await speak(config, text), type: "audio/mp4" } };
    }
    if (method === "POST" && path === "/app/ask") {
      const text = String(body?.text || "").trim();
      if (!text) return { status: 400, json: { error: "Send { text }" } };
      const messages = [{ role: "user", content: text }];
      if (["Valley", "South Side"].includes(body.location)) {
        messages.unshift({ role: "system", content: `For shop requests that don't name a house, use ${body.location}.` });
      }
      const out = await askAgent(messages, { location: body.location, turn: validTurn(body.turn) });
      const say = typeof out === "string" ? out : out.say;
      // The shop says itself whether it's waiting; otherwise a reply that ends in a question is.
      const done = typeof out?.done === "boolean" ? out.done : !/\?\s*$/.test(say);
      return { status: 200, json: { say, done } };
    }
    if (method === "POST" && path === "/app/timing") {
      const t = cleanTiming(body);
      if (Object.keys(t).length) bridgeLine("timing", t);
      return { status: 200, json: { ok: true } };
    }
    return { status: 404, json: { error: "No such app endpoint" } };
  } catch (err) {
    await audit(config, { source: "todo-app", kind: "error", name: `${method} ${path}`, input: body?.audio ? { audio: `${body.audio.length} characters` } : body && ("lat" in body || "lon" in body) ? { spot: "left out" } : body ?? null,
      ok: false, error: err.message, ms: Date.now() - started }, fetchFn).catch(() => {});
    return { status: err.status || (/^No to-do/.test(err.message) ? 404 : 502), json: { error: err.message } };
  }
}
