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
import { audit, newRequestId } from "../src/audit.mjs";
import { oneLine, plain, toGlasses } from "../src/display.mjs";
import { notify } from "../src/notify.mjs";

const ON_IT = "On it. I'll send the answer to your phone.";

// Sent ahead of the conversation on every glasses request, so the agent
// answers in a shape the G2 can show.
export const GLASSES_STYLE =
  "You are answering through Doug's Even G2 smart glasses, which show about 400 characters of plain text. " +
  "Reply in one or two short spoken-style sentences, under 400 characters. " +
  "No markdown, no headings, no bullet or numbered lists, no links, no emoji. " +
  "When there are several items, put them in one sentence separated by commas or semicolons. " +
  "Don't apologise for or mention earlier answers; just answer the question.";

// The same rules for answers Siri reads aloud (the /ask endpoint).
export const SPOKEN_STYLE =
  "You are answering through Siri, which reads your reply aloud to Doug in his AirPods. " +
  "Reply in a few short spoken sentences. No markdown, headings, bullet or numbered lists, links or emoji. " +
  "When there are several items, say them in one sentence separated by commas. " +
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

export const glassesSession = (now = new Date()) =>
  `glasses-${now.toLocaleDateString("en-CA", { timeZone: "America/New_York" })}`;

const completion = (content, model = "edith") => ({
  id: `chatcmpl-${newRequestId()}`,
  object: "chat.completion",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
});

async function askGateway(config, body, headers, requestId, fetchFn, { style = GLASSES_STYLE, session = glassesSession() } = {}) {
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
      messages: [{ role: "system", content: style }, ...(Array.isArray(body?.messages) ? body.messages : [])],
      user: body.user || session,
      stream: false,
    }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out?.error?.message || out?.error || `OpenClaw said ${res.status}`);
  const content = out?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("OpenClaw sent an empty answer");
  return content;
}

// Handles one glasses request; returns { status, json }. Work that outlives
// the deadline keeps running; `later` resolves when it is fully finished.
export async function handleRequest({ config, body, headers, fetchFn = fetch }) {
  const requestId = newRequestId();
  const text = lastUserText(body);
  const started = Date.now();
  const log = (entry) => audit(config, { requestId, source: "glasses", agent: "openclaw", ...entry }, fetchFn);
  await log({ kind: "request", input: text });

  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("deadline"), config.bridge.deadlineMs); });
  const work = askGateway(config, body, headers, requestId, fetchFn).then(
    (content) => ({ content }),
    (error) => ({ error }),
  );
  const first = await Promise.race([work, deadline]);
  clearTimeout(timer);

  if (first === "deadline") {
    const later = work.then(async (r) => {
      const ms = Date.now() - started;
      if (r.error) {
        await log({ kind: "error", name: "late answer", output: null, ok: false, error: r.error.message, ms });
        await notify(config, { message: `Sorry, that one failed: ${r.error.message}`, title: "EDITH", priority: "high" }, fetchFn).catch(() => {});
        return;
      }
      const full = plain(r.content);
      const sent = await notify(config, { message: full, title: `EDITH: ${text.slice(0, 40)}` }, fetchFn).then(() => true, () => false);
      await log({ kind: "alert", name: "late answer", output: full, ms, ok: sent, error: sent ? null : "ntfy failed" });
    });
    await log({ kind: "reply", output: ON_IT, ms: Date.now() - started, name: "deadline" });
    return { status: 200, json: completion(ON_IT), later };
  }

  const ms = Date.now() - started;
  if (first.error) {
    const say = toGlasses(`Sorry, EDITH couldn't answer: ${first.error.message}`, config.bridge.maxChars);
    await log({ kind: "reply", output: say, ms, ok: false, error: first.error.message });
    return { status: 200, json: completion(say), later: Promise.resolve() };
  }

  const full = plain(first.content);
  let say = toGlasses(full, config.bridge.maxChars);
  let later = Promise.resolve();
  if (say.length < oneLine(full).length && config.ntfy.topic) {
    say = toGlasses(full, config.bridge.maxChars - 22).replace(/…$/, "") + "… (rest on your phone)";
    later = notify(config, { message: full, title: `EDITH: ${text.slice(0, 40)}` }, fetchFn).catch(() => {});
  } else if (config.bridge.speakReplies !== false && config.ntfy.topic) {
    // Read-aloud copy for AirPods; the long and late answers above already went.
    later = notify(config, { message: oneLine(full), title: "EDITH" }, fetchFn).catch(() => {});
  }
  await log({ kind: "reply", output: say, ms });
  return { status: 200, json: completion(say), later };
}

// Siri Shortcut: POST /ask with {"text": "..."} (or the words as a plain-text
// body) and get the whole answer back as plain text, for Siri to read aloud.
// No 400-character trim and no phone notification; logged as source "siri".
export const siriSession = (now = new Date()) => `siri-${now.toLocaleDateString("en-CA", { timeZone: "America/New_York" })}`;

export async function handleAsk({ config, raw, fetchFn = fetch }) {
  let text = String(raw || "").trim();
  try { const j = JSON.parse(text); if (j && typeof j === "object") text = String(j.text ?? j.question ?? "").trim(); } catch {}
  const requestId = newRequestId();
  const started = Date.now();
  const log = (entry) => audit(config, { requestId, source: "siri", agent: "openclaw", ...entry }, fetchFn);
  if (!text) return { status: 400, text: "I didn't catch a question." };
  await log({ kind: "request", input: text });
  try {
    const content = await askGateway(config, { messages: [{ role: "user", content: text }] }, {}, requestId, fetchFn, { style: SPOKEN_STYLE, session: siriSession() });
    const say = oneLine(content);
    await log({ kind: "reply", output: say, ms: Date.now() - started });
    return { status: 200, text: say };
  } catch (err) {
    const say = `Sorry, EDITH couldn't answer: ${err.message}`;
    await log({ kind: "reply", output: say, ms: Date.now() - started, ok: false, error: err.message });
    return { status: 200, text: say };
  }
}

export function createBridge(config = loadConfig(), fetchFn = fetch) {
  if (!config.bridge.glassesToken) throw new Error("Set bridge.glassesToken in ~/.edith/config.json first");
  return createServer(async (req, res) => {
    // One line per request in ~/.edith/bridge.log, so a failed "verify" from
    // the Even app shows what it asked for. Never logs headers or tokens.
    const t0 = Date.now();
    const authed = () => sameToken(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.bridge.glassesToken);
    res.on("finish", () => {
      const auth = req.headers.authorization ? (authed() ? "token ok" : "wrong token") : "no token";
      console.log(`${new Date().toISOString()} ${req.socket.remoteAddress} ${req.method} ${req.url} ${auth} -> ${res.statusCode} (${Date.now() - t0}ms)`);
    });
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (!authed()) return send(401, { error: { message: "Wrong token" } });
    // The Even app's "verify" step: it lists models, then GETs the endpoint.
    const path = String(req.url || "").split("?")[0].replace(/\/+$/, "");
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
    if (path === "/ask") {
      const r = await handleAsk({ config, raw, fetchFn });
      res.writeHead(r.status, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(r.text);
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
  createBridge(config).listen(config.bridge.port, config.bridge.host, () => {
    console.log(`EDITH bridge listening on ${config.bridge.host}:${config.bridge.port} -> ${config.bridge.gatewayUrl}`);
  });
}
