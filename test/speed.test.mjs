// The speed work (2026-12-27): warm speech to text, the audit log in the
// background, the shop fast path, and timing lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { transcribe, resetWhisperServer, loopbackUrl } from "../src/listen.mjs";
import { audit, auditIdle, auditLater } from "../src/audit.mjs";
import { askShop, pendingShop, pingShop, resetShopPing } from "../src/shop.mjs";
import { routeShop } from "../src/shop-route.mjs";
import { loadTurns, prefixLastUser, UNCONFIRMED_SAY } from "../src/shop-fast.mjs";
import { handleApp } from "../src/app-api.mjs";
import { cleanTiming, bridgeLine } from "../src/timing.mjs";
import { readLines, report } from "../tools/timing.mjs";
import { createBridge, handleRequest } from "../bridge/server.mjs";
import { text as sendText } from "../src/imessage.mjs";
import { fakeWorld, sleep, testConfig } from "./helpers.mjs";

const tone = (samples) => { const b = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(10000 * Math.sin(i / 16000 * 2 * Math.PI * 440)), i * 2); return b; };
const whisper = (more = {}) => ({ whisper: { bin: "whisper-cli", model: "/m.bin", timeoutMs: 2000, serverUrl: "http://127.0.0.1:8791", serverTimeoutMs: 100, ...more } });
const cli = (said, seen = []) => async (bin, args, opts) => { seen.push({ bin, args, opts }); return { stdout: said }; };

// ---------- warm speech to text ----------

test("the warm server is used, with the hints, and the CLI isn't", async () => {
  resetWhisperServer();
  let form;
  let url;
  const fetchFn = async (u, init) => { url = u; form = init.body; return new Response(" What's on today? [BLANK_AUDIO]\n"); };
  const ran = [];
  const info = {};
  const heard = await transcribe(testConfig(whisper()), tone(400), cli("nope", ran), fetchFn, info);
  assert.equal(heard, "What's on today?");
  assert.equal(url, "http://127.0.0.1:8791/inference");
  assert.match(form.get("prompt"), /Perfexxxxion Pro Shop/);
  assert.equal(form.get("response_format"), "text");
  assert.equal(form.get("language"), "en");
  assert.equal(form.get("temperature"), "0");
  const wav = Buffer.from(await form.get("file").arrayBuffer());
  assert.equal(wav.toString("latin1", 0, 4), "RIFF");
  assert.equal(ran.length, 0);
  assert.equal(info.via, "server");
});

test("empty words from a healthy server are an answer, not a reason to try the CLI", async () => {
  resetWhisperServer();
  const ran = [];
  assert.equal(await transcribe(testConfig(whisper()), tone(400), cli("ghost words", ran), async () => new Response("Thank you.")), "");
  assert.equal(ran.length, 0);
});

test("server refused: the CLI hears it, and the server is tried again next time", async () => {
  resetWhisperServer();
  let tries = 0;
  const refused = async () => { tries++; const e = new TypeError("fetch failed"); e.cause = { code: "ECONNREFUSED" }; throw e; };
  const info = {};
  assert.equal(await transcribe(testConfig(whisper()), tone(400), cli("Hello."), refused, info), "Hello.");
  assert.equal(info.via, "cli");
  await transcribe(testConfig(whisper()), tone(400), cli("Hello."), refused);
  assert.equal(tries, 2, "nothing listening isn't held against it");
});

test("server timeout or 500: the CLI hears it with what's left of the time, and the server rests 30 s", async () => {
  const alive = setInterval(() => {}, 1000); // a pending fetch would keep node running; this stand-in doesn't
  for (const broken of [
    (u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
    async () => new Response("boom", { status: 500 }),
  ]) {
    resetWhisperServer();
    let tries = 0;
    const fetchFn = (u, init) => { tries++; return broken(u, init); };
    const seen = [];
    assert.equal(await transcribe(testConfig(whisper()), tone(400), cli("Book Mike.", seen), fetchFn), "Book Mike.");
    assert.ok(seen[0].opts.timeout <= 2000 && seen[0].opts.timeout >= 1000);
    await transcribe(testConfig(whisper()), tone(400), cli("Again."), fetchFn);
    assert.equal(tries, 1, "skipped for 30 s after a failure");
  }
  clearInterval(alive);
  resetWhisperServer();
});

test("a server that isn't this Mac is never sent audio", async () => {
  resetWhisperServer();
  for (const far of ["http://10.0.0.5:8791", "https://api.example.com", "http://127.0.0.1.evil.com:8791", "ftp://localhost/"]) {
    assert.equal(loopbackUrl(far), null, far);
    let called = false;
    const heard = await transcribe(testConfig(whisper({ serverUrl: far })), tone(400), cli("Local."), async () => { called = true; return new Response("x"); });
    assert.equal(heard, "Local.");
    assert.equal(called, false, far);
  }
  for (const near of ["http://127.0.0.1:8791", "http://localhost:8791", "http://[::1]:8791"]) assert.ok(loopbackUrl(near), near);
});

test("/app/listen pings the shop at most once a minute, never with local: true, and logs only numbers", async () => {
  resetShopPing();
  const pings = [];
  const w = fakeWorld({ shop: (body) => { pings.push(body); return { ok: true }; } });
  const config = testConfig({ bridge: { shopFastPath: true } });
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(l);
  try {
    const listen = async (c, pcm, run, f, info) => { info.via = "server"; info.ms = 270; return "Secret words"; };
    const audio = Buffer.from("abcd").toString("base64");
    const local = await handleApp({ config, method: "POST", path: "/app/listen", body: { audio, local: true, turn: "t1" }, fetchFn: w.fetchFn, listenLocal: listen });
    assert.deepEqual(local.json, { heard: "Secret words" });
    await sleep(5);
    assert.equal(pings.length, 0, "local: true never reaches the shop");
    await handleApp({ config, method: "POST", path: "/app/listen", body: { audio, turn: "t2" }, fetchFn: w.fetchFn, listen });
    await handleApp({ config, method: "POST", path: "/app/listen", body: { audio, turn: "t3" }, fetchFn: w.fetchFn, listen });
    await sleep(5);
    assert.deepEqual(pings, [{ ping: true }]);
  } finally { console.log = orig; }
  const stt = lines.filter((l) => l.startsWith("stt "));
  assert.equal(stt[0], 'stt {"turn":"t1","stt_ms":270,"via":"server"}');
  assert.ok(!lines.join("\n").includes("Secret"));
});

// ---------- the audit log in the background ----------

test("background audit rows keep their order and their own time", async () => {
  const config = testConfig();
  const w = fakeWorld();
  for (let i = 0; i < 5; i++) auditLater(config, { kind: "tool", name: `n${i}` }, w.fetchFn);
  await auditIdle();
  const rows = w.auditRows();
  assert.deepEqual(rows.map((r) => r.name), ["n0", "n1", "n2", "n3", "n4"]);
  assert.ok(rows.every((r, i) => i === 0 || r.ts >= rows[i - 1].ts));
});

test("D1 down or hanging: rows go to the fallback file, and the next row isn't held up forever", async () => {
  const config = testConfig();
  const w = fakeWorld();
  w.setD1Down(true);
  auditLater(config, { kind: "tool", name: "down" }, w.fetchFn);
  const hang = (url, init) => (String(url).startsWith("https://api.cloudflare.com/") ? new Promise(() => {}) : w.fetchFn(url, init));
  auditLater(config, { kind: "tool", name: "hung" }, hang, 50);
  const t0 = Date.now();
  await auditIdle();
  assert.ok(Date.now() - t0 < 1000);
  const file = readFileSync(join(config.home, "audit-fallback.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(file.map((r) => r.name), ["down", "hung"]);
  assert.match(file[1].error, /no answer/);
  assert.deepEqual(await audit(config, { kind: "tool", name: "cli" }, w.fetchFn), { stored: "file" }, "the CLI still waits for its row");
});

// ---------- the shop ----------

test("askShop saves the question it's waiting on, keeps the last finished state, and resumes it within 5 minutes", async () => {
  const config = testConfig();
  const seen = [];
  const replies = [
    { done: false, say: "Which Mike?", state: "S1" },
    { done: true, say: "Booked Mike Smith.", state: "S2" },
    { done: true, say: "Moved to 4.", state: "S3" },
    { done: true, say: "Fresh.", state: "S4" },
  ];
  const w = fakeWorld({ shop: (body) => { seen.push(body); return replies.shift(); } });
  const t0 = 5_000_000;
  await askShop(config, { text: "book Mike" }, w.fetchFn, t0);
  assert.deepEqual(pendingShop(config, "main", t0 + 10), { asked: "Which Mike?", savedAt: t0 });
  await askShop(config, { text: "Smith", resume: true }, w.fetchFn, t0 + 1000);
  assert.equal(seen[1].state, "S1");
  assert.equal(seen[1].resume, undefined, "a pending question is carried on, not resumed");
  assert.equal(pendingShop(config, "main", t0 + 1000), null);
  await askShop(config, { text: "make that 4", resume: true }, w.fetchFn, t0 + 60_000);
  assert.equal(seen[2].state, "S2");
  assert.equal(seen[2].resume, true);
  await askShop(config, { text: "what's open", resume: true }, w.fetchFn, t0 + 60_000 + 6 * 60_000);
  assert.equal(seen[3].state, "", "older than 5 minutes starts fresh");
});

test("shop errors say whether it may have happened anyway", async () => {
  const config = testConfig();
  const cases = [
    [() => new Response("{}", { status: 503 }), true],
    [() => new Response("not json", { status: 200 }), true],
    [() => new Response(JSON.stringify({ error: "Wrong password" }), { status: 401 }), false],
    [() => { throw new TypeError("socket hang up"); }, true],
  ];
  for (const [reply, unconfirmed] of cases) {
    const w = fakeWorld({ shop: reply });
    const fetchFn = async (u, i) => { if (String(u).startsWith("https://shop.test")) { const r = reply(); return r; } return w.fetchFn(u, i); };
    const err = await askShop(config, { text: "hi" }, fetchFn).catch((e) => e);
    assert.equal(err.unconfirmed, unconfirmed, err.message);
  }
  const alive = setInterval(() => {}, 1000);
  const slow = (u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const err = await askShop(config, { text: "hi", timeoutMs: 30 }, slow).catch((e) => e);
  assert.equal(err.unconfirmed, true);
  assert.match(err.message, /too long/);
  clearInterval(alive);
  const nopass = await askShop(testConfig({ proshop: { secret: "" } }), { text: "hi" }, fetchFn0).catch((e) => e);
  assert.equal(nopass.unconfirmed, false);
});
const fetchFn0 = async () => new Response("{}");

// ---------- which way it goes ----------

const NOW = 10_000_000;
const ctx = (over = {}) => ({ last: null, pending: null, recentText: "", busy: false, now: NOW, ...over });
const live = { by: "shop", reply: "You have Jared Morris at 3 and William Soma at 9:30.", done: true, at: NOW - 30_000 };
const justAsked = { last: { by: "shop", reply: "Which house is that in?", done: false, at: NOW - 20_000 }, pending: { asked: "Which house is that in?", savedAt: NOW - 20_000 } };
const shopOrNot = (t, c) => routeShop(t, c).to;

test("route: plain shop requests go to the shop", () => {
  for (const t of [
    "Do I have any appointments today?",
    "Make a new appointment tomorrow at 9.30 for William Soma, eval and drill blank ball.",
    "Put in a ProShop stock order in the ProShop app for a 15-pound pitch black, um, 78D.",
    "What's open Thursday?",
    "Has Mike's order come in yet?",
    "Book Kayla Friday at 3",
    "Make a work order to plug and redrill Mike's Phaze",
  ]) assert.equal(shopOrNot(t, ctx()), "shop", t);
});

test("route: follow-ups go to the shop only when it's live or just asked", () => {
  for (const t of ["What time is that appointment at?", "It's in the Pro Shop, Jared Morris."]) {
    assert.equal(shopOrNot(t, ctx()), "openclaw", `${t} (cold)`);
    assert.equal(shopOrNot(t, ctx({ last: live, recentText: live.reply })), "shop", `${t} (live)`);
    assert.equal(shopOrNot(t, ctx(justAsked)), "shop", `${t} (just asked)`);
  }
  assert.equal(shopOrNot("Yes.", ctx()), "openclaw");
  assert.equal(shopOrNot("Yes.", ctx(justAsked)), "shop");
  assert.equal(routeShop("Yes.", ctx(justAsked)).fresh, false);
  assert.equal(routeShop("What time is that appointment at?", ctx({ last: live })).resume, true);
  assert.equal(shopOrNot("Move it to 4", ctx({ last: live })), "shop");
  assert.equal(shopOrNot("Move it to 4", ctx()), "openclaw");
  // OpenClaw relayed the shop's question: still the shop's.
  const relayed = { last: { by: "openclaw", reply: "The shop asks: which house is that in?", at: NOW - 10_000 }, pending: justAsked.pending };
  assert.equal(shopOrNot("Valley.", ctx(relayed)), "shop");
  // A new question while the shop waits, with nothing shop-like in it.
  assert.equal(shopOrNot("What's the score of the Eagles game?", ctx(justAsked)), "openclaw");
  // Stale question: older than 5 minutes.
  assert.equal(shopOrNot("Yes.", ctx({ ...justAsked, pending: { ...justAsked.pending, savedAt: NOW - 6 * 60_000 } })), "openclaw");
});

test("route: everything else goes to OpenClaw", () => {
  for (const t of [
    "Now add a new thing in the backlog, drill Jared Morris' bowling ball, put it in my to-do list.",
    "Go ahead and change Jared Morris' ticket status to done.",
    "fire drill at school tomorrow",
    "Fire drill tomorrow morning",
    "order more thumb tape",
    "Text Kayla that my appointment is done",
    "Remind me to drill it tomorrow",
    "Pull up the spec sheet for Austin Smith",
    "What's the weather?",
    "Why did you say that?",
    "Try that again",
    "Send the invoice to Mike",
    "When I get back to main building email me my tickets",
    "Did you book Mike?",
    "",
  ]) assert.equal(shopOrNot(t, ctx()), "openclaw", t);
  assert.equal(shopOrNot("Do I have any appointments today?", ctx({ busy: true })), "openclaw", "busy");
  assert.equal(shopOrNot(`appointments ${"word ".repeat(80)}`, ctx()), "openclaw", "long");
  assert.equal(shopOrNot("Text Kayla yes", ctx(justAsked)), "openclaw", "OTHER wins even mid-question");
  const asking = { last: { by: "openclaw", reply: "Which Kayla do you mean?", at: NOW - 10_000 } };
  assert.equal(shopOrNot("Book Kayla Friday at 3", ctx(asking)), "openclaw", "answering OpenClaw's own question");
  assert.equal(shopOrNot("What time is my appointment this morning?", ctx()), "shop", "'this morning' isn't a reference back");
});

test("route: a ticket goes to the shop only when its name is in the live shop chat", () => {
  const t = "Go ahead and change Jared Morris' ticket status to done.";
  assert.equal(shopOrNot(t, ctx({ last: live, recentText: live.reply })), "shop");
  assert.equal(shopOrNot(t, ctx({ last: live, recentText: "Mike Smith at 4" })), "openclaw");
  assert.equal(shopOrNot(t, ctx({ last: { ...live, at: NOW - 6 * 60_000 }, recentText: live.reply })), "openclaw");
});

test("route: a shop request with a stale half-finished question starts fresh", () => {
  const stale = { last: { by: "openclaw", reply: "Done.", at: NOW - 10_000 }, pending: { asked: "Which Mike?", savedAt: NOW - 60_000 } };
  const r = routeShop("Do I have any appointments today?", ctx(stale));
  assert.equal(r.to, "shop");
  assert.equal(r.fresh, true);
});

// ---------- the fast path through the bridge ----------

const fast = (over = {}) => testConfig({ bridge: { shopFastPath: true, ...over } });
const glassesBody = (text) => ({ model: "openclaw", messages: [{ role: "user", content: text }] });
const answer = (content) => ({ choices: [{ message: { role: "assistant", content } }] });
const replyText = (r) => r.json.choices[0].message.content;

test("a shop request goes straight to the shop: no OpenClaw call, audited as the bridge's tool", async () => {
  const config = fast();
  const w = fakeWorld({ shop: () => ({ done: true, say: "You have Mike at 3.", state: "S", trace: ["list_appointments {} -> []"] }), gateway: () => answer("no") });
  const r = await handleRequest({ config, body: glassesBody("Do I have any appointments today?"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(replyText(r), "You have Mike at 3.");
  assert.equal(r.done, true);
  assert.equal(w.callsTo("https://gateway.test").length, 0);
  const rows = w.auditRows();
  assert.deepEqual(rows.map((x) => [x.kind, x.name, x.agent]), [["request", null, "bridge"], ["tool", "shop", "bridge"], ["reply", null, "bridge"]]);
  assert.equal(new Set(rows.map((x) => x.request_id)).size, 1);
  assert.match(rows[1].output, /list_appointments/);
});

test("OpenClaw's next turn gets the shop's turns as context, exactly once", async () => {
  const config = fast();
  const seen = [];
  const w = fakeWorld({ shop: () => ({ done: true, say: "Booked William Soma tomorrow at 9:30.", state: "S" }), gateway: (body) => { seen.push(body); return answer("Added."); } });
  await (await handleRequest({ config, body: glassesBody("Make a new appointment tomorrow at 9.30 for William Soma"), headers: {}, fetchFn: w.fetchFn })).later;
  const r = await handleRequest({ config, body: glassesBody("Put drill his ball in my to-do list"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  const users = seen[0].messages.filter((m) => m.role === "user");
  assert.equal(users.length, 1);
  assert.equal(users[0].content, "[Context only. The shop already handled this; don't do any of it again.\nDoug: Make a new appointment tomorrow at 9.30 for William Soma / Shop: Booked William Soma tomorrow at 9:30.]\nDoug now says: Put drill his ball in my to-do list");
  assert.equal(w.auditRows().find((x) => x.kind === "request" && x.agent === "openclaw").input, "Put drill his ball in my to-do list", "the log keeps Doug's own words");
  await (await handleRequest({ config, body: glassesBody("What's the weather?"), headers: {}, fetchFn: w.fetchFn })).later;
  assert.equal(seen[1].messages.at(-1).content, "What's the weather?");
});

test("if OpenClaw fails, the context goes again next time", async () => {
  const config = fast();
  let fail = true;
  const seen = [];
  const w = fakeWorld({
    shop: () => ({ done: true, say: "Booked.", state: "S" }),
    gateway: (body) => { seen.push(body); if (fail) { fail = false; return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503 }); } return answer("Ok."); },
  });
  await (await handleRequest({ config, body: glassesBody("Book Mike Friday at 3"), headers: {}, fetchFn: w.fetchFn })).later;
  await (await handleRequest({ config, body: glassesBody("what's on my to-do list"), headers: {}, fetchFn: w.fetchFn })).later;
  await (await handleRequest({ config, body: glassesBody("what's on my to-do list"), headers: {}, fetchFn: w.fetchFn })).later;
  assert.match(seen[0].messages.at(-1).content, /^\[Context only/);
  assert.match(seen[1].messages.at(-1).content, /^\[Context only/);
  assert.equal(loadTurns(config).unseen.length, 0);
});

test("a shop timeout or 5xx never reaches OpenClaw; it's marked unconfirmed and the question is dropped", async () => {
  for (const shop of [() => new Response("{}", { status: 502 }), () => new Response("<html>", { status: 200 })]) {
    const config = fast();
    mkdirSync(join(config.home, "sessions"), { recursive: true });
    writeFileSync(join(config.home, "sessions", "main.json"), JSON.stringify({ state: "OLD", savedAt: Date.now(), asked: "Which ball?" }));
    const seen = [];
    const w = fakeWorld({ shop, gateway: (body) => { seen.push(body); return answer("ok"); } });
    const r = await handleRequest({ config, body: glassesBody("Make a work order for Mike to plug his Phaze"), headers: {}, fetchFn: w.fetchFn });
    await r.later;
    assert.equal(replyText(r), UNCONFIRMED_SAY);
    assert.equal(w.callsTo("https://gateway.test").length, 0);
    assert.equal(existsSync(join(config.home, "sessions", "main.json")), false);
    const tool = w.auditRows().find((x) => x.name === "shop");
    assert.equal(tool.ok, 0);
    assert.match(tool.error, /^UNCONFIRMED/);
    await (await handleRequest({ config, body: glassesBody("what's on my to-do list"), headers: {}, fetchFn: w.fetchFn })).later;
    assert.match(seen[0].messages.at(-1).content, /UNCONFIRMED: may have been made; check first/);
  }
});

test("a quiet 'not for me' from the shop in which nothing ran goes to OpenClaw; one where something ran doesn't", async () => {
  const config = fast();
  const w = fakeWorld({ shop: () => ({ done: true, say: "", quiet: true, trace: ["time: claude 800ms"] }), gateway: () => answer("OpenClaw here.") });
  const r = await handleRequest({ config, body: glassesBody("Do I have any appointments today?"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(replyText(r), "OpenClaw here.");
  const config2 = fast();
  const w2 = fakeWorld({ shop: () => ({ done: true, say: "", quiet: true, trace: ["list_appointments {} -> []"] }), gateway: () => answer("OpenClaw here.") });
  const r2 = await handleRequest({ config: config2, body: glassesBody("Do I have any appointments today?"), headers: {}, fetchFn: w2.fetchFn });
  await r2.later;
  assert.equal(w2.callsTo("https://gateway.test").length, 0);
  assert.match(replyText(r2), /nothing is confirmed/);
});

test("a slow shop answer gets 'On it' and arrives through ntfy", async () => {
  const config = fast({ deadlineMs: 40 });
  const pushed = [];
  const w = fakeWorld({ shop: async () => { await sleep(120); return { done: true, say: "Open Thursday: 2, 3 and 5.", state: "S" }; }, ntfy: (body) => { pushed.push(body); return {}; } });
  const r = await handleRequest({ config, body: glassesBody("What's open Thursday?"), headers: {}, fetchFn: w.fetchFn });
  assert.match(replyText(r), /^On it/);
  await r.later;
  assert.equal(pushed[0], "Open Thursday: 2, 3 and 5.");
  assert.equal(w.callsTo("https://gateway.test").length, 0);
});

test("a yes that went to the shop can't send a text that's waiting", async () => {
  const config = fast();
  const sent = [];
  const run = async (script, args) => { if (/send msg/.test(script)) { sent.push(args); return "sent"; } return "Kayla Smith\t7175550111\tmobile"; };
  const w = fakeWorld({ shop: () => ({ done: false, say: "Delete Mike's 3 o'clock?", state: "S" }) });
  await sendText(config, "Kayla", "Your ball is ready", { run, now: Date.now() - 1000 });   // shown to Doug
  await (await handleRequest({ config, body: glassesBody("Delete Mike's appointment today"), headers: {}, fetchFn: w.fetchFn })).later;
  const r = await handleRequest({ config, body: glassesBody("Yes."), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(w.callsTo("https://shop.test").length, 2, "the yes went to the shop");
  await assert.rejects(sendText(config, "Kayla", "Your ball is ready", { yes: true, run }), /hasn't said yes/);
  assert.equal(sent.length, 0);
});

test("/app/ask on the shop path passes the house and uses the shop's own done; the reply has no new fields", async () => {
  const config = fast();
  const seen = [];
  const w = fakeWorld({ shop: (body) => { seen.push(body); return { done: false, say: "Which Mike, Smith or Jones.", state: "S" }; } });
  const server = createBridge(config, w.fetchFn).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const orig = console.log;
  const lines = [];
  console.log = (l) => lines.push(String(l));
  try {
    const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST",
      headers: { Authorization: "Bearer glasses", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const res = await post("/app/ask", { text: "Book Mike Friday at 3", location: "South Side", turn: "ab12" });
    assert.deepEqual(await res.json(), { say: "Which Mike, Smith or Jones.", done: false });
    assert.equal(seen[0].location, "South Side");
    const t = await post("/app/timing", { turn: "ab12", held: 2100, listen: 300.5, ask: 1800, total: 5000, words: "secret", speakStart: -1 });
    assert.deepEqual(await t.json(), { ok: true });
  } finally { console.log = orig; server.close(); }
  assert.ok(lines.includes('timing {"turn":"ab12","held":2100,"ask":1800,"total":5000}'), lines.join("\n"));
  assert.ok(lines.some((l) => /^route \{"turn":"ab12","route":"shop","why":"shop words","ms":\d+\}$/.test(l)), lines.join("\n"));
  assert.ok(!lines.join("\n").includes("secret") && !lines.join("\n").includes("Mike"));
});

test("shopFastPath false sends shop requests to OpenClaw", async () => {
  const config = testConfig({ bridge: { shopFastPath: false } });
  const w = fakeWorld({ gateway: () => answer("Via OpenClaw.") });
  const r = await handleRequest({ config, body: glassesBody("Do I have any appointments today?"), headers: {}, fetchFn: w.fetchFn });
  await r.later;
  assert.equal(replyText(r), "Via OpenClaw.");
  assert.equal(w.callsTo("https://shop.test").length, 0);
});

test("context goes ahead of only the last user message, and keeps array content's words", () => {
  const unseen = [{ at: 1, doug: "a", shop: "b", done: true }];
  const msgs = [{ role: "system", content: "s" }, { role: "user", content: "old" }, { role: "assistant", content: "x" }, { role: "user", content: [{ type: "text", text: "new" }] }];
  const out = prefixLastUser(msgs, unseen);
  assert.equal(out[1].content, "old");
  assert.match(out[3].content, /Doug now says: new$/);
  assert.equal(msgs[3].content[0].text, "new", "the original isn't changed");
});

// ---------- timing ----------

test("timing keeps only known steps as whole ms, and the report gives median and p90", () => {
  assert.deepEqual(cleanTiming({ turn: "BAD!", held: 5, listen: 1.5, ask: 700000, total: 10, x: 1 }), { held: 5, total: 10 });
  const out = bridgeLine("route", { turn: "t", route: "shop", why: "Doug said: book Mike?", ms: 12.4 }, () => {});
  assert.deepEqual(out, { turn: "t", route: "shop", ms: 12 });
  const log = [
    ...[100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((n) => `timing {"total":${n}}`),
    'stt {"stt_ms":270,"via":"server"}', "2026-12-27T00:00:00Z 1.2.3.4 POST /app/ask token ok -> 200 (10ms)", "timing {broken",
  ].join("\n");
  const rows = readLines(log);
  assert.equal(rows.timing.length, 10);
  const text = report(rows);
  assert.match(text, /glasses: total\s+median\s+500 ms\s+p90\s+900 ms\s+\(10\)/);
  assert.match(text, /hearing \(server\)\s+median\s+270 ms/);
});

test("a weekday goes to the shop with its coming date", async () => {
  const { withDates } = await import("../src/shop.mjs");
  const sunday = Date.parse("2026-12-27T21:58:00Z");   // Sunday afternoon in New York
  assert.equal(withDates("Any appointments Tuesday?", sunday), "Any appointments Tuesday? (Tuesday means 2026-12-29)");
  assert.equal(withDates("Monday's list and friday", sunday), "Monday's list and friday (Monday means 2026-12-28, Friday means 2027-01-01)");
  for (const same of ["Any appointments last Tuesday?", "Book Mike next Friday", "What's on Sunday?", "Any appointments tomorrow?"]) {
    assert.equal(withDates(same, sunday), same);
  }
  // Late evening in New York is already the next day in UTC.
  assert.match(withDates("Monday", Date.parse("2026-12-28T03:00:00Z")), /Monday means 2026-12-28/);
});

test("the same question for another day stays with the shop, only while it's talking", async () => {
  const { routeShop } = await import("../src/shop-route.mjs");
  const now = Date.now();
  const live = { last: { by: "shop", reply: "No appointments today.", done: true, at: now - 20000 }, now };
  for (const w of ["What about tomorrow?", "And Tuesday?", "How about South Side?", "Tomorrow?"]) {
    assert.deepEqual([routeShop(w, live).to, routeShop(w, live).resume], ["shop", true], w);
    assert.equal(routeShop(w, { now }).to, "openclaw", w);
  }
  assert.equal(routeShop("What about tomorrow's weather?", live).to, "openclaw");
});
