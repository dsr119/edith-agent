// The bridge sits between the glasses and OpenClaw on the Mac mini.
//
//   G2 "Hey Even" -> Even app -> (Tailscale) -> this bridge -> OpenClaw gateway
//
// Why it exists (from people who built this before us):
// - The Even app gives up after about 30 seconds and shows nothing. The bridge
//   answers by deadlineMs (22 s) no matter what: a slow job gets "On it" and
//   its answer arrives later as a phone notification (ntfy), which the G2 shows.
// - The glasses show ~400 characters of plain text. Replies are cleaned and
//   trimmed here; a trimmed answer is also sent whole to the phone.
// - Every request, reply and failure goes to the audit log.
//
// The Even app sends an OpenAI-style chat request (POST to the exact URL you
// enter, Bearer token, body { model, messages }) and expects a chat
// completion back, not a stream.
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { loadConfig } from "../src/config.mjs";
import { auditIdle, auditLater, newRequestId } from "../src/audit.mjs";
import { oneLine, plain, toGlasses } from "../src/display.mjs";
import { notify } from "../src/notify.mjs";
import { heardDoug } from "../src/consent.mjs";
import { handleApp } from "../src/app-api.mjs";
import { MIRROR_PAGE, readShot, takeShot } from "../src/mirror.mjs";
import { loadTurns, prefixLastUser, recordOpenClawTurn, routeFor, shopTurn } from "../src/shop-fast.mjs";
import { bridgeLine } from "../src/timing.mjs";
import { readState } from "../src/places.mjs";
import { reportPing, runJobs } from "../src/reminders.mjs";

const ON_IT = "On it. I'll send the answer to your phone.";

// Sent ahead of the conversation on every glasses request, so the agent
// answers in a shape the G2 can show.
export const GLASSES_STYLE =
  "You are answering through Doug's Even G2 smart glasses, which show about 400 characters of plain text. " +
  "Reply in one or two short spoken-style sentences, under 400 characters. " +
  "No markdown, no headings, no bullet or numbered lists, no links, no emoji. " +
  "When there are several items, put them in one sentence separated by commas or semicolons. " +
  "If you need to ask Doug something, the question is your reply; never use a tool that waits for his answer, because the glasses can't show it. " +
  "Pass on only what Doug said: never answer a question for him or add a price, name or yes he didn't give. " +
  "Doug's texts (iMessage), email, to-dos, places and reminders, shop and spec sheets are all reached with the `edith` command, each described in its edith- skill. " +
  "Never say you can't see or do one of these without running its command first in this turn, whatever earlier messages in this chat say: what you can do changes. " +
  "Don't apologise for or mention earlier answers; just answer the question.";

function sameToken(given, expected) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(String(expected || ""));
  return a.length === b.length && b.length > 0 && timingSafeEqual(a, b);
}

export function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user") continue;
    const c = msgs[i].content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.filter((p) => p?.type === "text").map((p) => p.text).join(" ");
  }
  return "";
}

// One OpenClaw conversation per day and per start of the bridge. A conversation
// keeps the skills it began with, and believes what it said earlier, so after an
// update EDITH would go on saying she can't do something she now can.
const STARTED = Math.floor(Date.now() / 1000).toString(36);
export const glassesSession = (now = new Date()) =>
  `glasses-${now.toLocaleDateString("en-CA", { timeZone: "America/New_York" })}-${STARTED}`;

const completion = (content, model = "edith") => ({
  id: `chatcmpl-${newRequestId()}`,
  object: "chat.completion",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
});

async function askGateway(config, body, headers, requestId, fetchFn) {
  const res = await fetchFn(config.bridge.gatewayUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.bridge.gatewayToken}`,
      "x-openclaw-agent-id": headers["x-openclaw-agent-id"] || "main",
      "x-edith-request-id": requestId,
    },
    // One OpenClaw conversation per day, so "Hey Even" follow-ups keep their
    // context without the history (and the cost) growing forever.
    body: JSON.stringify({
      ...body,
      messages: [{ role: "system", content: GLASSES_STYLE }, ...(Array.isArray(body?.messages) ? body.messages : [])],
      user: body.user || glassesSession(),
      stream: false,
    }),
    // Without this a stuck OpenClaw says nothing: no late answer, no error.
    signal: AbortSignal.timeout(config.bridge.giveUpMs),
  }).catch((err) => { throw err.name === "TimeoutError" ? new Error("EDITH got stuck on that one. Ask again.") : err; });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out?.error?.message || out?.error || `OpenClaw said ${res.status}`);
  const content = out?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("OpenClaw sent an empty answer");
  return content;
}

// OpenClaw turns still running: while one is, everything goes to OpenClaw, in order.
let openclawBusy = 0;

// Handles one glasses request; returns { status, json, done? }. Work that
// outlives the deadline keeps running; `later` resolves when it is fully
// finished, the audit log included. `done` is set when the shop answered (it
// says itself whether it's waiting for an answer).
export async function handleRequest({ config, body, headers, fetchFn = fetch, source = "glasses", location, turn }) {
  const requestId = newRequestId();
  const text = lastUserText(body);
  const started = Date.now();
  const route = routeFor(config, text, { busy: openclawBusy > 0 });
  const agent = route.to === "shop" ? "bridge" : "openclaw";
  const log = (entry) => auditLater(config, { requestId, source, agent, ...entry }, fetchFn);
  log({ kind: "request", input: text });
  heardDoug(config, text, Date.now(), route.to);   // so a "yes" to sending a text can be checked

  const viaOpenClaw = () => {
    const { unseen } = loadTurns(config);
    const messages = prefixLastUser(body?.messages, unseen);
    openclawBusy++;
    return askGateway(config, { ...body, messages }, headers, requestId, fetchFn)
      .then((content) => {
        recordOpenClawTurn(config, { doug: text, reply: plain(content), seen: unseen });
        return { content };
      }, (error) => ({ error }))
      .finally(() => { openclawBusy--; });
  };
  const work = route.to === "shop"
    ? shopTurn(config, { text, location, route }, fetchFn).then((r) => {
      bridgeLine("route", { turn, route: r.passToOpenClaw ? "shop>openclaw" : "shop", why: route.why, ms: r.ms });
      if (r.passToOpenClaw) return viaOpenClaw();
      log({ kind: "tool", name: "shop", input: text, output: [r.say, ...(r.trace || [])].join("\n"), ms: r.ms,
        ok: !r.error, error: r.error ? `${r.unconfirmed ? "UNCONFIRMED: " : ""}${r.error}` : null });
      return { content: r.say, done: r.done };
    })
    : viaOpenClaw();
  if (route.to !== "shop") work.then(() => bridgeLine("route", { turn, route: "openclaw", why: route.why, ms: Date.now() - started }));

  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("deadline"), config.bridge.deadlineMs); });
  const first = await Promise.race([work, deadline]);
  clearTimeout(timer);

  if (first === "deadline") {
    const later = work.then(async (r) => {
      const ms = Date.now() - started;
      if (r.error) {
        log({ kind: "error", name: "late answer", output: null, ok: false, error: r.error.message, ms });
        await notify(config, { message: `Sorry, that one failed: ${r.error.message}`, title: "EDITH", priority: "high" }, fetchFn).catch(() => {});
        return auditIdle();
      }
      const full = plain(r.content);
      const sent = await notify(config, { message: full, title: `EDITH: ${text.slice(0, 40)}` }, fetchFn).then(() => true, () => false);
      log({ kind: "alert", name: "late answer", output: full, ms, ok: sent, error: sent ? null : "ntfy failed" });
      return auditIdle();
    });
    log({ kind: "reply", output: ON_IT, ms: Date.now() - started, name: "deadline" });
    return { status: 200, json: completion(ON_IT), later };
  }

  const ms = Date.now() - started;
  if (first.error) {
    const say = toGlasses(`Sorry, EDITH couldn't answer: ${first.error.message}`, config.bridge.maxChars);
    log({ kind: "reply", output: say, ms, ok: false, error: first.error.message });
    return { status: 200, json: completion(say), later: auditIdle() };
  }

  const full = plain(first.content);
  let say = toGlasses(full, config.bridge.maxChars);
  let pushed = Promise.resolve();
  if (say.length < oneLine(full).length && config.ntfy.topic) {
    say = toGlasses(full, config.bridge.maxChars - 22).replace(/…$/, "") + "… (rest on your phone)";
    pushed = notify(config, { message: full, title: `EDITH: ${text.slice(0, 40)}` }, fetchFn).catch(() => {});
  }
  log({ kind: "reply", output: say, ms });
  const out = { status: 200, json: completion(say), later: pushed.then(() => auditIdle()) };
  if (typeof first.done === "boolean") out.done = first.done;
  return out;
}

// What a request's log line shows: never the query (the hub's weather sends a
// rounded spot there) and never a place link's code.
export function logPath(url) {
  const path = String(url || "").split("?")[0];
  return path.startsWith("/at/") ? "/at/..." : path.replace(/[0-9a-f]{40,}/gi, "...");
}

const PLACE_LINK = /^\/at\/([0-9a-f]{48})\/(arrive|leave)\/(\d+)\/?$/;

// An iPhone Shortcut's "I arrived" / "I left". Its code can do this and nothing
// else, so the glasses code (which opens texts) never goes into Shortcuts.
async function placeLink(config, req, res, fetchFn) {
  const say = (status, text) => {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(text);
  };
  const m = PLACE_LINK.exec(String(req.url || "").split("?")[0]);
  let code = "";
  try { code = readState(config).code; } catch { /* a damaged file: no link works */ }
  if (!m || !["GET", "POST"].includes(req.method) || !sameToken(m[1], code)) return say(404, "Not a working link.");
  try {
    const { place } = await reportPing(config, Number(m[3]), m[2]);
    say(200, `OK. EDITH knows you ${m[2] === "arrive" ? "arrived at" : "left"} ${place}.`);
  } catch (err) {
    return say(err.status === 404 ? 404 : 503, err.status === 404 ? err.message : "EDITH is busy. Try again.");
  }
  runJobs(config, { fetchFn }).catch((err) => console.error(`Place reminders: ${err.message}`));
}

export function createBridge(config = loadConfig(), fetchFn = fetch) {
  if (!config.bridge.glassesToken) throw new Error("Set bridge.glassesToken in ~/.edith/config.json first");
  return createServer(async (req, res) => {
    // One line per request in ~/.edith/bridge.log, so a failed "verify" from
    // the Even app shows what it asked for. Never logs headers or tokens.
    const t0 = Date.now();
    const authed = () => sameToken(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.bridge.glassesToken);
    res.on("finish", () => {
      // The mirror sends a copy on every swipe; only its failures are worth a line.
      if (String(req.url || "").startsWith("/app/mirror") && res.statusCode < 400) return;
      const auth = String(req.url || "").startsWith("/at/") ? "place link" : req.headers.authorization ? (authed() ? "token ok" : "wrong token") : "no token";
      console.log(`${new Date().toISOString()} ${req.socket.remoteAddress} ${req.method} ${logPath(req.url)} ${auth} -> ${res.statusCode} (${Date.now() - t0}ms)`);
    });
    // The glasses app runs in the Even app's web view, a different origin:
    // it needs CORS, and its Authorization header makes the browser ask first.
    const CORS = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Max-Age": "600",
    };
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json", ...CORS });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "OPTIONS") { res.writeHead(204, CORS); return res.end(); }
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    // The mirror page itself holds no data: it asks for the glasses code and
    // then reads /app/mirror with it, like the glasses app does.
    if (req.method === "GET" && /^\/mirror\/?(\?.*)?$/.test(String(req.url || ""))) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
      return res.end(MIRROR_PAGE);
    }
    if (String(req.url || "").startsWith("/at/")) return placeLink(config, req, res, fetchFn);
    if (!authed()) return send(401, { error: { message: "Wrong token" } });
    const path = String(req.url || "").split("?")[0].replace(/\/+$/, "");
    if (path.startsWith("/app/")) {
      let appBody = null;
      if (req.method === "POST") {
        let raw = "";
        for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) return send(413, { error: "Too big" }); }
        try { appBody = JSON.parse(raw || "{}"); } catch { return send(400, { error: "Send JSON" }); }
      }
      const query = new URL(String(req.url || ""), "http://bridge").searchParams;
      if (path === "/app/mirror") {
        const r = req.method === "POST" ? takeShot(appBody) : await readShot(query.get("after"));
        return send(r.status, r.json);
      }
      const r = await handleApp({ config, method: req.method, path, query, body: appBody, fetchFn, host: req.headers.host,
        // Hold-to-talk in the app gets the same agent and the same daily
        // conversation as "Hey Even".
        askAgent: async (messages, { location, turn } = {}) => {
          const out = await handleRequest({ config, body: { model: "openclaw", messages }, headers: {}, fetchFn, source: "glasses-app", location, turn });
          return { say: out.json.choices[0].message.content, done: out.done };
        } });
      return send(r.status, r.json);
    }
    // The Even app's "verify" step: it lists models, then GETs the endpoint.
    if (req.method === "GET" && path.endsWith("/models")) {
      return send(200, { object: "list", data: [{ id: "edith", object: "model", created: 0, owned_by: "edith" }] });
    }
    if (req.method === "GET" || req.method === "HEAD") return send(200, { ok: true, agent: "edith" });
    if (req.method !== "POST") return send(405, { error: { message: "POST only" } });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1_000_000) return send(413, { error: { message: "Too big" } });
    }
    let body;
    try { body = JSON.parse(raw || "{}"); } catch { return send(400, { error: { message: "Send JSON" } }); }
    try {
      const { status, json } = await handleRequest({ config, body, headers: req.headers, fetchFn });
      send(status, json);
    } catch (err) {
      send(200, completion(toGlasses(`Sorry, the bridge hit a problem: ${err.message}`)));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const server = createBridge(config).listen(config.bridge.port, config.bridge.host, () => {
    console.log(`EDITH bridge listening on ${config.bridge.host}:${config.bridge.port} -> ${config.bridge.gatewayUrl}`);
  });
  // launchd stops the bridge with SIGTERM: write what's left of the audit log first (3 s at most).
  process.once("SIGTERM", () => {
    server.close();
    const giveUp = new Promise((r) => setTimeout(r, 3000).unref());
    Promise.race([auditIdle(), giveUp]).finally(() => process.exit(0));
  });
  // Place reminders that are waiting (a retry, or work left when the Mac went off).
  const due = () => runJobs(config).catch((err) => console.error(`Place reminders: ${err.message}`));
  due();
  setInterval(due, 30_000).unref();
}
