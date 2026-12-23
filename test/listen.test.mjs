import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { cleanHeard, transcribe } from "../src/listen.mjs";
import { handleApp } from "../src/app-api.mjs";
import { createBridge } from "../bridge/server.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const whisper = { bin: "whisper-cli", model: "/m.bin", timeoutMs: 1000 };

test("audio becomes a 16 kHz wav for whisper, and is deleted afterwards", async () => {
  let file;
  const heard = await transcribe(testConfig({ whisper }), Buffer.alloc(320), async (bin, args) => {
    file = args[args.indexOf("-f") + 1];
    const b = readFileSync(file);
    assert.equal(b.toString("latin1", 0, 4), "RIFF");
    assert.equal(b.readUInt32LE(24), 16000);
    assert.equal(b.length, 364);
    return { stdout: "\n What's on my\n to-do list?\n" };
  });
  assert.equal(heard, "What's on my to-do list?");
  assert.equal(existsSync(file), false);
});

test("silence and noise aren't words; no model says so", async () => {
  assert.equal(cleanHeard(" [BLANK_AUDIO]\n (wind blowing) *music*"), "");
  await assert.rejects(transcribe(testConfig({ whisper: { ...whisper, model: "" } }), Buffer.alloc(2)), /isn't set up/);
});

test("a failed recording is logged without the audio", async () => {
  const w = fakeWorld();
  const r = await handleApp({ config: testConfig(), method: "POST", path: "/app/listen", body: { audio: "QUJDRA==" },
    fetchFn: w.fetchFn, listen: async () => { throw new Error("Speech failed"); } });
  assert.equal(r.status, 502);
  const row = w.auditRows().at(-1);
  assert.match(row.input, /8 characters/);
  assert.doesNotMatch(row.input, /QUJDRA/);
});

test("/app/ask reaches OpenClaw in the glasses conversation, with the house, and knows a question", async () => {
  const seen = [];
  const w = fakeWorld({ gateway: (body) => { seen.push(body); return { choices: [{ message: { content: "Text Mike his ball is ready. **Send it?**" } }] }; } });
  const server = createBridge(testConfig(), w.fetchFn).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/app/ask`, { method: "POST",
      headers: { Authorization: "Bearer glasses", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "text Mike his ball is ready", location: "South Side" }) });
    assert.deepEqual(await res.json(), { say: "Text Mike his ball is ready. Send it?", done: false });
    assert.match(seen[0].user, /^glasses-/);
    assert.match(JSON.stringify(seen[0].messages), /South Side/);
    assert.deepEqual(w.auditRows().map((x) => [x.source, x.kind]), [["glasses-app", "request"], ["glasses-app", "reply"]]);
  } finally { server.close(); }
});
