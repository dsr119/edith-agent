import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge, glassesSession, handleRequest, lastUserText } from "../bridge/server.mjs";
import { fakeWorld, sleep, testConfig } from "./helpers.mjs";

const glassesBody = (text) => ({ model: "openclaw", messages: [{ role: "user", content: text }] });
const answer = (content) => ({ choices: [{ message: { role: "assistant", content } }] });
const replyText = (r) => r.json.choices[0].message.content;

test("a quick answer goes straight to the glasses, cleaned, and is logged", async () => {
  const config = testConfig();
  const seen = [];
  const w = fakeWorld({ gateway: (body, headers) => { seen.push({ body, headers }); return answer("**Booked** Mike for [Tuesday](https://x)."); } });
  const r = await handleRequest({ config, body: glassesBody("book Mike Tuesday"), headers: { "x-openclaw-agent-id": "main" }, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(replyText(r), "Booked Mike for Tuesday.");
  assert.equal(r.json.object, "chat.completion");
  assert.equal(seen[0].headers.Authorization, "Bearer gw");
  assert.equal(seen[0].headers["x-openclaw-agent-id"], "main");
  assert.equal(seen[0].body.stream, false);
  assert.match(seen[0].body.user, /^glasses-\d{4}-\d{2}-\d{2}-\w+$/, "one OpenClaw session per day");
  const rows = w.auditRows();
  assert.deepEqual(rows.map((x) => x.kind), ["request", "reply"]);
  assert.equal(rows[0].input, "book Mike Tuesday");
  assert.equal(rows[0].request_id, rows[1].request_id);
  assert.equal(rows[1].output, "Booked Mike for Tuesday.");
});

test("a long answer is trimmed for the glasses and sent whole to the phone", async () => {
  const config = testConfig();
  const pushed = [];
  const long = Array.from({ length: 120 }, (_, i) => `item${i}`).join(" ");
  const w = fakeWorld({ gateway: () => answer(long), ntfy: (body) => { pushed.push(body); return {}; } });
  const r = await handleRequest({ config, body: glassesBody("list everything"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.ok(replyText(r).length <= 400);
  assert.match(replyText(r), /… \(rest on your phone\)$/);
  assert.equal(pushed[0], long);
});

test("a slow answer gets 'On it' before the deadline, then arrives as an alert", async () => {
  const config = testConfig({ bridge: { deadlineMs: 50 } });
  const pushed = [];
  const w = fakeWorld({
    gateway: async () => { await sleep(150); return answer("Here is the full summary."); },
    ntfy: (body, headers) => { pushed.push({ body, title: headers.Title }); return {}; },
  });
  const started = Date.now();
  const r = await handleRequest({ config, body: glassesBody("summarize my week"), headers: {}, fetchFn: w.fetchFn });
  assert.ok(Date.now() - started < 140, "answered before the slow job finished");
  assert.match(replyText(r), /^On it/);
  await r.later;
  assert.equal(pushed[0].body, "Here is the full summary.");
  assert.equal(pushed[0].title, "EDITH: summarize my week");
  assert.deepEqual(w.auditRows().map((x) => x.kind), ["request", "reply", "alert"]);
});

test("an OpenClaw that never answers ends in an alert and a logged error", async () => {
  const config = testConfig({ bridge: { deadlineMs: 20, giveUpMs: 80 } });
  const pushed = [];
  const w = fakeWorld({ ntfy: (body) => { pushed.push(body); return {}; } });
  const alive = setInterval(() => {}, 1000); // a pending fetch would keep node running; this stand-in doesn't
  const stuck = (url, init) => (String(url) === config.bridge.gatewayUrl
    ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
    : w.fetchFn(url, init));
  const r = await handleRequest({ config, body: glassesBody("make an invoice"), headers: {}, fetchFn: stuck });
  assert.match(replyText(r), /^On it/);
  await r.later;
  clearInterval(alive);
  assert.match(pushed[0], /got stuck/);
  assert.equal(w.auditRows().at(-1).kind, "error");
});

test("when OpenClaw fails, the glasses still get an answer and the failure is logged", async () => {
  const config = testConfig();
  const w = fakeWorld({ gateway: () => new Response(JSON.stringify({ error: { message: "model overloaded" } }), { status: 503 }) });
  const r = await handleRequest({ config, body: glassesBody("hi"), headers: {}, fetchFn: w.fetchFn });
  assert.match(replyText(r), /couldn't answer: model overloaded/);
  await r.later; // the audit log is written in the background
  const last = w.auditRows().at(-1);
  assert.equal(last.ok, 0);
  assert.equal(last.error, "model overloaded");
});

test("the HTTP server checks the glasses token", async () => {
  const config = testConfig();
  const w = fakeWorld({ gateway: () => answer("Hello Doug.") });
  const server = createBridge(config, w.fetchFn);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const post = (token) => fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(glassesBody("hi")) });
    assert.equal((await post("nope")).status, 401);
    const ok = await post("glasses");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, "Hello Doug.");
    assert.equal((await fetch(`${url}health`)).status, 200);
  } finally {
    server.close();
  }
});

test("finds the last thing Doug said", () => {
  assert.equal(lastUserText({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: [{ type: "text", text: "c" }] }] }), "c");
  assert.equal(lastUserText({}), "");
});

test("the daily session follows Doug's time zone", () => {
  assert.match(glassesSession(new Date("2026-12-20T03:30:00Z")), /^glasses-2026-12-19-\w+$/);
  assert.match(glassesSession(new Date("2026-12-20T05:30:00Z")), /^glasses-2026-12-20-\w+$/);
});

test("the glasses style rules go to OpenClaw first, and a flattened list is not sent to the phone", async () => {
  const config = testConfig();
  const seen = [];
  const pushed = [];
  const w = fakeWorld({
    gateway: (body) => { seen.push(body); return answer("Open:\n1. Clean room\n2. Clean car"); },
    ntfy: (body) => { pushed.push(body); return {}; },
  });
  const r = await handleRequest({ config, body: glassesBody("what's on my list"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(seen[0].messages[0].role, "system");
  assert.match(seen[0].messages[0].content, /No markdown/);
  assert.deepEqual(seen[0].messages.slice(1), [{ role: "user", content: "what's on my list" }]);
  assert.equal(replyText(r), "Open: Clean room; Clean car");
  assert.equal(pushed.length, 0);
});

test("the Even app's verify calls (GET models, GET the endpoint) pass with the token, and only with it", async () => {
  const config = testConfig();
  const w = fakeWorld({ gateway: () => answer("hi") });
  const server = createBridge(config, w.fetchFn);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  try {
    const models = await get("/v1/models", "glasses");
    assert.equal(models.status, 200);
    assert.equal((await models.json()).data[0].id, "edith");
    assert.equal((await get("/v1/chat/completions", "glasses")).status, 200);
    assert.equal((await get("/v1/models", "nope")).status, 401);
    assert.equal((await get("/v1/chat/completions")).status, 401);
  } finally {
    server.close();
  }
});
