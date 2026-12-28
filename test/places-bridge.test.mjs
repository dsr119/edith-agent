import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge, logPath } from "../bridge/server.mjs";
import { addPlace, readState } from "../src/places.mjs";
import { addRule } from "../src/reminders.mjs";
import { fakeWorld, sleep, testConfig } from "./helpers.mjs";

async function serve(config, w) {
  const server = createBridge(config, w.fetchFn);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token = "glasses", method = "GET", body } = {}) => fetch(base + path, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { server, base, call };
}

function captureLog() {
  const lines = [];
  const was = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  return { lines, stop: () => { console.log = was; } };
}

test("logPath hides queries and place codes", () => {
  assert.equal(logPath("/app/hub?lat=41.01&lon=-75.02"), "/app/hub");
  assert.equal(logPath(`/at/${"a".repeat(48)}/arrive/1`), "/at/...");
});

test("a place link can only say arrived or left; the glasses code can't use it", async () => {
  const config = testConfig({ bridge: { host: "100.64.0.9", port: 8790 } });
  const w = fakeWorld({ ntfy: () => ({}) });
  await addPlace(config, { name: "Main building" });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "Grab the projector" } });
  const log = captureLog();
  const { server, call } = await serve(config, w);
  try {
    const places = await (await call("/app/places")).json();
    const link = places.places[0].links.arrive;
    assert.match(link, /^http:\/\/100\.64\.0\.9:8790\/at\/[0-9a-f]{48}\/arrive\/1$/);
    const path = new URL(link).pathname;
    const code = path.split("/")[2];
    let r = await call(path, { token: null });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "OK. EDITH knows you arrived at Main building.");
    assert.equal((await call(`/at/${code}/leave/1`, { token: null, method: "POST" })).status, 200);
    assert.equal((await call(`/at/${code}/arrive/7`, { token: null })).status, 404);
    assert.equal(await (await call(`/at/${"0".repeat(48)}/arrive/1`, { token: null })).text(), "Not a working link.");
    assert.equal((await call("/at/glasses/arrive/1")).status, 404, "the glasses code isn't a place code");
    for (const p of ["/app/todos", "/app/texts", "/app/places"]) assert.equal((await call(p, { token: code })).status, 401, p);
    assert.equal((await call("/v1/chat/completions", { token: code, method: "POST", body: { messages: [] } })).status, 401);
    await call("/app/hub?lat=41.0123&lon=-75.0123").catch(() => {});
    await sleep(50);
    const all = log.lines.join("\n") + JSON.stringify(w.auditRows());
    assert.doesNotMatch(all, new RegExp(code));
    assert.doesNotMatch(all, /41\.0123|75\.0123/);
    assert.match(log.lines.join("\n"), /GET \/at\/\.\.\. place link -> 200/);
  } finally { log.stop(); server.close(); }
});

test("the Shortcut gets its answer while slow work is still going", async () => {
  const config = testConfig();
  let release;
  const w = fakeWorld({ ntfy: () => new Promise((r) => { release = () => r({}); }) });
  await addPlace(config, { name: "Main building" });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "x" } });
  const { server, call } = await serve(config, w);
  try {
    const code = (await (await call("/app/places")).json()).places[0].links.arrive.split("/")[4];
    const t = Date.now();
    const r = await call(`/at/${code}/arrive/1`, { token: null });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t < 1000);
    await sleep(100);
    assert.equal(typeof release, "function", "the alert is on its way");
    release();
  } finally { server.close(); }
});

test("the app: save a spot, report where it is, see the reminder, mark it seen; no spot in the audit", async () => {
  const config = testConfig();
  const w = fakeWorld({ ntfy: () => ({}) });
  const { server, call } = await serve(config, w);
  try {
    let r = await (await call("/app/places/save", { method: "POST", body: { name: "Main building", lat: 41.0111, lon: -75.0111, accuracy: 12, age: 1 } })).json();
    assert.equal(r.say, "Saved. Main building is where you are now, give or take 150 meters.");
    await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "Grab the projector" } });
    await call("/app/where", { method: "POST", body: { lat: 41.0611, lon: -75.0111, accuracy: 12, age: 0 } });
    await call("/app/where", { method: "POST", body: { lat: 41.0611, lon: -75.0111, accuracy: 12, age: 0 } });
    // Coming back after more than five minutes.
    const { here } = readState(config);
    here[1].since = new Date(Date.now() - 10 * 60000).toISOString();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${config.home}/places.json`, JSON.stringify({ ...readState(config), here }));
    r = await (await call("/app/where", { method: "POST", body: { lat: 41.0111, lon: -75.0111, accuracy: 12, age: 0 } })).json();
    assert.deepEqual(r, { ok: true, ran: 1 });
    const items = (await (await call("/app/reminders")).json()).items;
    assert.equal(items[0].text, "Grab the projector");
    await call("/app/reminders/seen", { method: "POST", body: { id: items[0].id } });
    assert.deepEqual((await (await call("/app/reminders")).json()).items, []);
    assert.equal((await call("/app/where", { method: "POST", body: { lat: "bad" } })).status, 200);
    assert.equal((await call("/app/places/save", { method: "POST", body: { name: "X", lat: 41.0222, lon: -75.0222, accuracy: 500, age: 0 } })).status, 400);
    await sleep(50);
    assert.doesNotMatch(JSON.stringify(w.auditRows()), /41\.0|75\.0/);
  } finally { server.close(); }
});
