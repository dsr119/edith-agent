import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addPlace, applyFix, applyPing, editPlace, findPlace, metres, readState, removePlace, savePlaceHere, speakPlaces, withState, MIN, HOUR } from "../src/places.mjs";
import { testConfig } from "./helpers.mjs";

// Made-up spots, nowhere real.
const HOME = { lat: 41.0, lon: -75.0 };
const north = (m) => ({ lat: HOME.lat + m / 111_320, lon: HOME.lon });
const T0 = Date.parse("2026-12-28T13:00:00Z");

function world() {
  const state = readState(testConfig());
  state.places.push({ id: 1, name: "Main building", aliases: ["IU"], ...HOME, radius: 150, shortcut: { arrive: null, leave: null } });
  return state;
}
const at = (state, spot, t, extra = {}) => applyFix(state, { ...spot, accuracy: 20, age: 0, ...extra }, t).map((e) => e.event);

test("finding a place by name, alias or 'the ...'; ambiguous and unknown", async () => {
  const config = testConfig();
  await addPlace(config, { name: "Main building", aliases: "IU, the office" });
  await addPlace(config, { name: "Main street" });
  const s = readState(config);
  assert.equal(findPlace(s, "the main building").name, "Main building");
  assert.equal(findPlace(s, "iu").name, "Main building");
  assert.equal(findPlace(s, "office").name, "Main building");
  assert.throws(() => findPlace(s, "main"), /^Error: Which place: Main building, Main street\?$/);
  assert.throws(() => findPlace(s, "Valley"), /I don't know "Valley"\. Places: Main building, Main street\. To add it: edith place add "Valley"/);
  await assert.rejects(addPlace(config, { name: "the IU" }), /already a place called Main building/);
});

test("the first look never fires; out then in fires once; staying fires nothing", () => {
  const s = world();
  assert.deepEqual(at(s, north(2000), T0), []);
  assert.deepEqual(at(s, HOME, T0 + 30 * MIN), ["arrive"]);
  assert.deepEqual(at(s, HOME, T0 + 31 * MIN), []);
  const s2 = world();
  assert.deepEqual(at(s2, HOME, T0), [], "already there on the first look");
});

test("leaving needs a second look unless he's far away", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(at(s, north(400), T0 + MIN), [], "one look out");
  assert.deepEqual(at(s, HOME, T0 + 2 * MIN), [], "back in: it was drift");
  assert.deepEqual(at(s, north(400), T0 + 3 * MIN), []);
  assert.deepEqual(at(s, north(400), T0 + 4 * MIN), ["leave"]);
  assert.deepEqual(at(s, north(400), T0 + 5 * MIN), []);
  const far = world();
  at(far, HOME, T0);
  assert.deepEqual(at(far, north(2000), T0 + MIN), ["leave"]);
});

test("back within 5 minutes, driving past, bad or old fixes: nothing", () => {
  const s = world();
  at(s, HOME, T0);
  at(s, north(2000), T0 + MIN);
  assert.deepEqual(at(s, HOME, T0 + 4 * MIN), [], "away under 5 minutes");
  const d = world();
  at(d, north(2000), T0);
  assert.deepEqual(at(d, HOME, T0 + 30 * MIN, { moving: true }), [], "driving past");
  assert.deepEqual(at(d, HOME, T0 + 31 * MIN, { accuracy: 300 }), []);
  assert.deepEqual(at(d, HOME, T0 + 32 * MIN, { age: 200 }), []);
  assert.deepEqual(applyFix(d, { lat: NaN, lon: -75 }, T0 + 33 * MIN), []);
  assert.deepEqual(applyFix(d, { lat: "41", lon: -75 }, T0 + 33 * MIN), []);
  assert.deepEqual(at(d, HOME, T0 + 34 * MIN), ["arrive"]);
});

test("the iPhone's word wins for 10 minutes", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(applyPing(s, 1, "leave", T0 + 10 * MIN).map((e) => e.event), ["leave"]);
  assert.deepEqual(at(s, HOME, T0 + 13 * MIN), [], "a stale fix from inside");
  assert.deepEqual(at(s, north(2000), T0 + 14 * MIN), []);
  assert.deepEqual(at(s, HOME, T0 + 40 * MIN), ["arrive"]);
  assert.throws(() => applyPing(s, 9, "arrive", T0), (e) => e.status === 404);
});

test("a leave after half a day unseen is silent; an arrive after 14 h fires", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(at(s, north(2000), T0 + 13 * HOUR), []);
  assert.deepEqual(at(s, HOME, T0 + 27 * HOUR), ["arrive"]);
});

test("saving where he is: needs a fresh, sure spot, and nothing fires while he's there", async () => {
  const config = testConfig();
  await assert.rejects(savePlaceHere(config, { name: "Valley" }, T0), /I don't know where you are right now/);
  await assert.rejects(savePlaceHere(config, { name: "Valley", fix: { ...HOME, accuracy: 180, age: 0 } }, T0), /within 180 meters/);
  const said = await savePlaceHere(config, { name: "Valley", fix: { ...HOME, accuracy: 10, age: 3 } }, T0);
  assert.equal(said, "Saved. Valley is where you are now, give or take 150 meters.");
  const s = readState(config);
  assert.equal(s.here[1].in, true);
  assert.deepEqual(at(s, HOME, T0 + 10 * MIN), []);
  assert.equal(speakPlaces(s), "Valley: spot saved, no iPhone Shortcut yet");
  assert.doesNotMatch(speakPlaces(s), /41|75/);
  assert.equal(statSync(join(config.home, "places.json")).mode & 0o777, 0o600);
});

test("edit and delete; a place with reminders can't go", async () => {
  const config = testConfig();
  await addPlace(config, { name: "Shop" });
  assert.equal(await editPlace(config, "shop", { title: "Valley", aliases: "the shop" }), "Updated Valley.");
  await withState(config, (s) => { s.rules.push({ id: 1, placeId: 1, doneAt: null }, { id: 3, placeId: 1, doneAt: null }); });
  await assert.rejects(removePlace(config, "valley"), /^Error: Valley has reminders #1 and #3\. Delete those first\.$/);
  await withState(config, (s) => { s.rules = []; });
  assert.equal(await removePlace(config, "the shop"), "Deleted Valley.");
  assert.equal(speakPlaces(readState(config)), "No places yet.");
});

test("20 writers at once lose nothing; a killed one leaves no lock; a damaged file is left alone", async () => {
  const config = testConfig();
  await Promise.all(Array.from({ length: 20 }, (_, i) => addPlace(config, { name: `Place ${i}` })));
  assert.equal(readState(config).places.length, 20);
  // A process killed while it holds the lock doesn't keep the next one waiting.
  const child = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);`,
  join(config.home, "places.lock")], { stdio: ["ignore", "pipe", "ignore"] });
  await once(child.stdout, "data");
  const waiting = addPlace(config, { name: "After the lock" });
  child.kill("SIGKILL");
  await waiting;
  writeFileSync(join(config.home, "places.json"), "{not json");
  await assert.rejects(addPlace(config, { name: "x" }), /damaged/);
  assert.equal(readFileSync(join(config.home, "places.json"), "utf8"), "{not json");
});

test("metres is about right", () => {
  assert.ok(Math.abs(metres(HOME, north(1000)) - 1000) < 2);
});

test("app only: there again after hours unseen counts as arriving; not with a working Shortcut", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(at(s, HOME, T0 + 3 * HOUR), []);
  assert.deepEqual(at(s, HOME, T0 + 24 * HOUR), ["arrive"]);
  assert.deepEqual(at(s, HOME, T0 + 24 * HOUR + MIN), []);
  const p = world();
  applyPing(p, 1, "arrive", T0);
  at(p, HOME, T0 + MIN);
  assert.deepEqual(at(p, HOME, T0 + 24 * HOUR), []);
});

test("circles that differ: the app doesn't undo the iPhone's word before it has agreed once", () => {
  const s = world();
  at(s, north(3000), T0);
  applyPing(s, 1, "arrive", T0 + HOUR);                  // parked 400 m away, inside the iPhone's bigger circle
  for (const m of [5, 12, 20, 30]) assert.deepEqual(at(s, north(400), T0 + HOUR + m * MIN), []);
  assert.deepEqual(at(s, HOME, T0 + HOUR + 35 * MIN), [], "walks in: no second arrival");
  assert.deepEqual(at(s, north(3000), T0 + 3 * HOUR), ["leave"], "a real leave still counts");
  const q = world();
  at(q, HOME, T0);
  applyPing(q, 1, "leave", T0 + HOUR);
  assert.deepEqual(at(q, north(120), T0 + HOUR + 11 * MIN), [], "still near: not back again");
});

test("one bad look doesn't use up a leave", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(at(s, north(2000), T0 + MIN, { accuracy: 150 }), []);
  assert.deepEqual(at(s, HOME, T0 + 2 * MIN), []);
  at(s, north(400), T0 + 10 * MIN);
  assert.deepEqual(at(s, north(400), T0 + 70 * MIN), [], "an hour later is a new first look");
  assert.deepEqual(at(s, north(400), T0 + 71 * MIN), ["leave"]);
});

test("an arrive Shortcut alone: the app reports leaving as soon as he's plainly gone", () => {
  const s = world();
  applyPing(s, 1, "arrive", T0);
  assert.deepEqual(at(s, north(400), T0 + 3 * HOUR), [], "parked near, however long");
  assert.deepEqual(at(s, north(10_000), T0 + 3 * HOUR + MIN), ["leave"]);
  const both = world();
  both.places[0].shortcut.leave = new Date(T0).toISOString();
  applyPing(both, 1, "arrive", T0);
  assert.deepEqual(at(both, north(10_000), T0 + HOUR), [], "that's the leave Shortcut's job");
});

test("there all day with the app shut isn't a new arrival; sparse looks far away still count", () => {
  const s = world();
  at(s, HOME, T0);
  assert.deepEqual(at(s, HOME, T0 + 7 * HOUR), []);
  assert.deepEqual(at(s, north(5000), T0 + 7 * HOUR + 6 * MIN, { accuracy: 65 }), []);
  assert.deepEqual(at(s, north(5000), T0 + 7 * HOUR + 12 * MIN, { accuracy: 65 }), ["leave"]);
});
