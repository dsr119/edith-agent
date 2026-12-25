import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../bridge/server.mjs";
import { FORGET_MS, readShot, resetMirror, takeShot } from "../src/mirror.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const shot = (over = {}) => ({
  page: 1, asleep: false,
  boxes: [
    { id: 1, name: "htime", kind: "text", x: 0, y: 0, w: 284, h: 96, border: 1, borderColor: 8, radius: 8, pad: 6, capture: 1, content: "9:41 PM", textColor: 4 },
    { id: 10, name: "tile0", kind: "image", x: 0, y: 100, w: 2, h: 2, border: 0, borderColor: 0, radius: 0, pad: 0, capture: 0 },
  ],
  images: { 10: "AAECAw==" },
  ...over,
});

test("keeps the newest screen, and pictures until the page changes", async () => {
  resetMirror();
  assert.equal(takeShot(shot(), 1000).status, 200);
  takeShot(shot({ images: {}, boxes: shot().boxes.map((b) => (b.id === 1 ? { ...b, content: "9:42 PM" } : b)) }), 2000);
  let r = (await readShot(undefined, { now: () => 2500 })).json;
  assert.equal(r.on, true);
  assert.equal(r.boxes[0].content, "9:42 PM");
  assert.equal(r.images[10], "AAECAw==");
  assert.equal(r.ageMs, 500);
  takeShot(shot({ page: 2, images: {} }), 3000);
  r = (await readShot(undefined, { now: () => 3000 })).json;
  assert.deepEqual(r.images, {});
});

test("switched off or quiet for long, the screen is forgotten", async () => {
  resetMirror();
  takeShot(shot(), 0);
  let r = (await readShot(undefined, { now: () => FORGET_MS + 1 })).json;
  assert.equal(r.on, false);
  assert.deepEqual(r.boxes, []);
  takeShot(shot(), 0);
  takeShot({ page: -1 }, 10);
  r = (await readShot(undefined, { now: () => 20 })).json;
  assert.equal(r.on, false);
  assert.deepEqual(r.images, {});
});

test("refuses junk and oversized pictures", () => {
  resetMirror();
  assert.equal(takeShot(null).status, 400);
  assert.equal(takeShot({ page: 1, boxes: new Array(40).fill({}) }).status, 400);
  assert.equal(takeShot(shot({ images: { 10: "A".repeat(60000) } })).status, 400);
});

test("a long poll answers as soon as a new screen comes", async () => {
  resetMirror();
  takeShot(shot(), 0);
  const { seq } = (await readShot()).json;
  const waiting = readShot(seq, { waitMs: 2000 });
  setTimeout(() => takeShot(shot({ boxes: [shot().boxes[0]], images: {} })), 20);
  const t0 = Date.now();
  const r = (await waiting).json;
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.seq, seq + 1);
  const quiet = (await readShot(r.seq, { waitMs: 30 })).json;
  assert.equal(quiet.seq, r.seq);
});

test("the bridge: the page is open, the screen needs the glasses code", async () => {
  resetMirror();
  const server = createBridge(testConfig(), fakeWorld().fetchFn).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/mirror`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /EDITH glasses mirror/);
    assert.equal((await fetch(`${base}/app/mirror`)).status, 401);
    const post = await fetch(`${base}/app/mirror`, { method: "POST", headers: { Authorization: "Bearer glasses", "Content-Type": "application/json" }, body: JSON.stringify(shot()) });
    assert.equal(post.status, 200);
    const got = await (await fetch(`${base}/app/mirror`, { headers: { Authorization: "Bearer glasses" } })).json();
    assert.equal(got.boxes[0].content, "9:41 PM");
  } finally {
    server.close();
    resetMirror();
  }
});
