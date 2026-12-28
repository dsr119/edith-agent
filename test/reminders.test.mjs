import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addPlace, readState, withState, MIN, HOUR } from "../src/places.mjs";
import { addRule, describe, fire, markSeen, parseDays, recentItems, removeRule, reportFix, reportPing, runJobs, setPaused, speakRecent, speakRules, tryRule } from "../src/reminders.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const T0 = Date.parse("2026-12-28T15:00:00Z");    // a Monday, 10 AM in New York
const pushes = (w) => w.callsTo("https://ntfy.test").map((c) => String(c.body));

async function setup(details = false) {
  const config = testConfig({ alerts: { details } });
  await addPlace(config, { name: "Main building" });
  return config;
}

test("confirmations say what will happen and what isn't set up", async () => {
  const config = await setup();
  assert.equal(await addRule(config, { event: "arrive", place: "main building", action: { kind: "tickets" } }, T0),
    "Set, #1: every time you get to Main building, I'll email you what you did on tickets. EDITH can't notice Main building yet. On your phone, in EDITH settings, Places: save the spot when you're there, or add the iPhone Shortcut.");
  await reportPing(config, 1, "leave", T0);
  assert.equal(await addRule(config, { event: "leave", place: "main building", action: { kind: "remind", text: "Lock the back door" }, days: "mon-fri", between: "08:00-17:00" }, T0),
    `Set, #2: next time you leave Main building, Monday to Friday between 8 AM and 5 PM, I'll remind you: "Lock the back door".`);
  await reportPing(config, 1, "arrive", T0);
  assert.match(await addRule(config, { event: "arrive", place: "main building", action: { kind: "todos", tag: "IU19" } }, T0),
    /every time you get to Main building, I'll show you your iu19 to-dos\. You're there now, so it starts with your next arrival\.$/);
  await assert.rejects(addRule(config, { event: "arrive", place: "main building", action: { kind: "text", text: "hi" } }), /can only remind you, email you your ticket summary/);
  assert.match(speakRules(readState(config)), /^#1: every time/);
  assert.deepEqual(parseDays("sat,sun"), [6, 7]);
  assert.equal(parseDays("mon-sun"), null);
});

test("a reminder: pushed without details, shown once, and used up", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "Grab the projector" } }, T0);
  assert.deepEqual(await reportPing(config, 1, "arrive", T0), { place: "Main building", ran: 1 });
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  assert.deepEqual(pushes(w), [`You have a reminder. Say "Hey Even, what's my reminder?"`]);
  const items = recentItems(readState(config), T0);
  assert.deepEqual(items.map((i) => [i.place, i.event, i.text]), [["Main building", "arrive", "Grab the projector"]]);
  assert.equal(await speakRecent(config, T0), "At Main building, 10:00 AM: Grab the projector");
  assert.equal(await speakRecent(config, T0), "No new place reminders.");
  await reportPing(config, 1, "leave", T0 + HOUR);
  assert.equal((await reportPing(config, 1, "arrive", T0 + 2 * HOUR)).ran, 0, "once");
  assert.equal(w.auditRows().filter((r) => r.source === "places").length, 1);
  assert.doesNotMatch(JSON.stringify(w.auditRows()), /Main building|projector/);
});

test("details on: the text goes; the place name never does", async () => {
  const config = await setup(true);
  const w = fakeWorld({ ntfy: () => ({}) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "Grab the projector" } }, T0);
  await reportPing(config, 1, "arrive", T0);
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  assert.deepEqual(pushes(w), ["Grab the projector"]);
  assert.ok(w.callsTo("https://ntfy.test").every((c) => !JSON.stringify(c).includes("Main building")));
});

test("the iPhone and the app reporting one arrival make one job; two pings 5 s apart too", async () => {
  const config = await setup();
  await withState(config, (s) => Object.assign(s.places[0], { lat: 41, lon: -75 }));
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "x" }, once: false }, T0);
  await reportFix(config, { lat: 41.02, lon: -75, accuracy: 20, age: 0 }, T0 - HOUR);
  await reportPing(config, 1, "arrive", T0);
  await reportPing(config, 1, "arrive", T0 + 5000);
  assert.equal((await reportFix(config, { lat: 41, lon: -75, accuracy: 20, age: 0 }, T0 + MIN)).ran, 0);
  assert.equal(readState(config).jobs.length, 1);
});

test("pause, days, and a window across midnight in New York time, winter and summer", async () => {
  const config = await setup();
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "x" }, once: false, days: "fri", between: "22:00-02:00" }, T0);
  const sat1am = Date.parse("2027-01-02T06:00:00Z");    // Saturday 1 AM EST: Friday night's window
  const sat10pm = Date.parse("2027-01-03T03:00:00Z");   // Saturday 10 PM
  const s = readState(config);
  assert.equal(fire(s, [{ placeId: 1, event: "arrive" }], sat10pm), 0);
  assert.equal(fire(s, [{ placeId: 1, event: "arrive" }], sat1am), 1);
  const summer = { ...s.rules[0], days: null, from: "09:00", to: "10:00", last: null };
  const july = readState(config); july.rules = [summer];
  assert.equal(fire(july, [{ placeId: 1, event: "arrive" }], Date.parse("2026-07-01T13:30:00Z")), 1, "9:30 EDT");
  july.rules[0].last = null;
  assert.equal(fire(july, [{ placeId: 1, event: "arrive" }], Date.parse("2026-07-01T14:30:00Z")), 0, "10:30 EDT");
  await setPaused(config, 1, true);
  assert.equal((await reportPing(config, 1, "arrive", sat1am)).ran, 0);
  assert.equal(await setPaused(config, 1, false), "#1 is on again.");
  assert.equal(await removeRule(config, 1), "Deleted #1.");
  await assert.rejects(removeRule(config, 1), /No reminder #1\./);
});

test("ntfy down: tried again later, and the item stays for the glasses", async () => {
  const config = await setup();
  let up = false;
  const w = fakeWorld({ ntfy: () => (up ? {} : new Response("no", { status: 500 })) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "x" } }, T0);
  await reportPing(config, 1, "arrive", T0);
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  assert.equal(recentItems(readState(config), T0).length, 1);
  up = true;
  await runJobs(config, { now: T0 + 30_000, fetchFn: w.fetchFn });
  assert.equal(pushes(w).length, 1, "waits for its retry time");
  await runJobs(config, { now: T0 + 2 * MIN, fetchFn: w.fetchFn });
  assert.equal(pushes(w).length, 2);
  assert.equal(readState(config).jobs[0].pushed, true);
});

test("to-dos: D1 down is retried, then a clear failure after an hour", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "todos" } }, T0);
  await reportPing(config, 1, "arrive", T0);
  w.setD1Down(true);
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  assert.equal(readState(config).jobs[0].status, "pending");
  await runJobs(config, { now: T0 + HOUR + MIN, fetchFn: w.fetchFn });
  const job = readState(config).jobs[0];
  assert.equal(job.status, "failed");
  assert.equal(job.say.text, "I couldn't get your to-dos.");
});

test("a job left half done by a crash is taken again after 3 minutes", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "briefing" } }, T0);
  await reportPing(config, 1, "arrive", T0);
  await withState(config, (s) => { s.jobs[0].lease = new Date(T0).toISOString(); });
  await runJobs(config, { now: T0 + MIN, fetchFn: w.fetchFn });
  assert.equal(readState(config).jobs[0].status, "pending");
  await runJobs(config, { now: T0 + 4 * MIN, fetchFn: w.fetchFn });
  assert.equal(readState(config).jobs[0].status, "done");
  assert.match(readState(config).jobs[0].say.text, /^It's Monday/);
});

test("try runs it now without using it up, and without an alert", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "Grab it" } }, T0);
  assert.equal(await tryRule(config, 1, { now: T0, fetchFn: w.fetchFn }), "Grab it");
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  assert.equal(pushes(w).length, 0);
  assert.equal(readState(config).rules[0].doneAt, null);
  assert.equal(describe(readState(config).rules[0], "X"), `next time you get to X, I'll remind you: "Grab it".`);
  await markSeen(config, 1);
});

test("a hung alert doesn't hold up a job's own clock, and a seen reminder isn't pushed late", async () => {
  const config = await setup();
  let up = false;
  const w = fakeWorld({ ntfy: () => (up ? {} : new Response("no", { status: 500 })) });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "remind", text: "x" } }, T0);
  await reportPing(config, 1, "arrive", T0);
  await runJobs(config, { now: T0, fetchFn: w.fetchFn });
  const n = pushes(w).length;
  await markSeen(config, 1);
  up = true;
  await runJobs(config, { now: T0 + 10 * MIN, fetchFn: w.fetchFn });
  assert.equal(pushes(w).length, n);
  assert.throws(() => parseDays("mon-wed-fri"), /mon,wed,fri/);
});
