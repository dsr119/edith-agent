import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addPlace, readState, withState, MIN, HOUR } from "../src/places.mjs";
import { addRule, recentItems, removeRule, reportPing, runJobs, sendTicketsNow, tryRule } from "../src/reminders.mjs";
import { nyMidnight, sendTicketSummary } from "../src/ticket-summary.mjs";
import { run } from "../bin/edith.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const T0 = Date.parse("2026-12-28T19:00:00Z");     // Monday 2 PM in New York
const SECRET = "ZZ-STUDENT-NAME-ZZ";

/** A stand-in for src/work.mjs. Every field and every error carries SECRET. */
function fakeWork({ tickets = [{ id: 2085, title: SECRET, requester: SECRET, state: "Closed", did: ["closed"], notes: [SECRET] }],
  load = null, send = null, late = [] } = {}) {
  const calls = { since: [], sent: [] };
  const mod = {
    workSince: async (_c, since, _now, { until } = {}) => {
      if (until) return { since, tickets: late };        // the second look, for emails that came late
      calls.since.push(since.toISOString());
      return load ? load() : { since, tickets };
    },
    ticketSummary: (list, label) => ({ subject: `What I did on tickets ${SECRET}`, text: `${label}\n${list.map((t) => t.title).join("\n")}` }),
    sendSelf: async (_c, mail) => { calls.sent.push(mail); if (send) return send(); },
  };
  return { calls, work: async () => mod };
}

async function setup() {
  const config = testConfig();
  await addPlace(config, { name: "Main building" });
  await addRule(config, { event: "arrive", place: "main building", action: { kind: "tickets" } }, T0);
  return config;
}
const arrive = (config, t) => reportPing(config, 1, "arrive", t);
const go = (config, w, fake, t) => runJobs(config, { now: t, fetchFn: w.fetchFn, sendSummary: (c, o) => sendTicketSummary(c, { ...o, work: fake.work }) });

function everythingSaid(config, w, extra = []) {
  const files = readdirSync(config.home).map((f) => { try { return readFileSync(join(config.home, f), "utf8"); } catch { return ""; } });
  return [...files, JSON.stringify(w.auditRows()), JSON.stringify(w.calls), ...extra].join("\n");
}

test("midnight in New York, winter and summer", () => {
  assert.equal(nyMidnight(new Date(T0)).toISOString(), "2026-12-28T05:00:00.000Z");
  assert.equal(nyMidnight(new Date("2026-07-01T03:30:00Z")).toISOString(), "2026-06-30T04:00:00.000Z");
});

test("sent: one email, a count only, and the marker is when the reading began", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork();
  await arrive(config, T0);
  await go(config, w, fake, T0);
  assert.equal(fake.calls.sent.length, 1);
  assert.equal(fake.calls.since[0], "2026-12-28T05:00:00.000Z", "first time: since midnight");
  assert.match(fake.calls.sent[0].text, /^today\n/);
  const s = readState(config);
  assert.equal(s.tickets.since, new Date(T0).toISOString());
  assert.equal(s.jobs[0].status, "done");
  assert.deepEqual(w.callsTo("https://ntfy.test").map((c) => c.body), ["I emailed you your ticket summary: 1 ticket."]);
  // Later: only since the last one.
  await reportPing(config, 1, "leave", T0 + HOUR);
  await arrive(config, T0 + 2 * HOUR);
  await go(config, w, fake, T0 + 2 * HOUR);
  assert.equal(fake.calls.since[1], new Date(T0).toISOString());
  assert.match(fake.calls.sent[1].text, /^since 2:00 PM today\n/);
  assert.doesNotMatch(everythingSaid(config, w), new RegExp(SECRET));
});

test("nothing done: no email, no alert, marker stays", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork({ tickets: [{ id: 1, title: SECRET, state: "Open", did: [], notes: [] }] });
  await arrive(config, T0);
  await go(config, w, fake, T0);
  assert.equal(fake.calls.sent.length, 0);
  assert.equal(w.callsTo("https://ntfy.test").length, 0);
  assert.equal(readState(config).tickets.since, "2026-12-28T05:00:00.000Z");
  assert.equal(recentItems(readState(config), T0).length, 0);
});

test("not connected: one warning, waits, then sends once connected", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  let connected = false;
  const fake = fakeWork({ load: () => { if (!connected) throw Object.assign(new Error(`not connected ${SECRET}`), { work: true, status: 401 }); return { tickets: [{ id: 1, title: SECRET, did: "closed" }] }; } });
  const missing = { work: async () => { throw new Error(`Cannot find module ${SECRET}`); } };
  await arrive(config, T0);
  await runJobs(config, { now: T0, fetchFn: w.fetchFn, sendSummary: (c, o) => sendTicketSummary(c, { ...o, work: missing.work }) });
  await go(config, w, fake, T0 + 2 * MIN);
  assert.deepEqual(w.callsTo("https://ntfy.test").map((c) => c.body), ["Your ticket summary is waiting. Work email isn't connected, so nothing was sent. I'll keep trying."]);
  assert.equal(readState(config).jobs[0].status, "pending");
  connected = true;
  await go(config, w, fake, T0 + 10 * MIN);
  assert.equal(fake.calls.sent.length, 1);
  assert.equal(readState(config).jobs[0].status, "done");
  assert.doesNotMatch(everythingSaid(config, w), new RegExp(SECRET));
});

test("a refused send is rebuilt next time; warns after the third try", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  let refuse = true;
  const fake = fakeWork({ send: () => { if (refuse) throw Object.assign(new Error(`A subject is ${SECRET}`), { work: true, status: 400 }); } });
  await arrive(config, T0);
  for (const m of [0, 2, 5]) await go(config, w, fake, T0 + m * MIN);
  assert.equal(fake.calls.since.length, 3, "read again each time, nothing kept");
  assert.equal(w.callsTo("https://ntfy.test").length, 1);
  refuse = false;
  await go(config, w, fake, T0 + 20 * MIN);
  assert.equal(readState(config).jobs[0].status, "done");
  assert.doesNotMatch(everythingSaid(config, w), new RegExp(SECRET));
});

test("an unknown outcome stops and says so; the same time is covered next time", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork({ send: () => { throw new Error(`socket hang up ${SECRET}`); } });
  await arrive(config, T0);
  await go(config, w, fake, T0);
  await go(config, w, fake, T0 + HOUR);
  assert.equal(fake.calls.sent.length, 1, "never sent twice");
  const s = readState(config);
  assert.equal(s.jobs[0].status, "failed");
  assert.equal(s.tickets.since, "2026-12-28T05:00:00.000Z");
  assert.match(s.jobs[0].say.text, /^I couldn't confirm your ticket summary was sent/);
  assert.doesNotMatch(everythingSaid(config, w), new RegExp(SECRET));
});

test("after a crash mid-send it isn't sent again", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork();
  await arrive(config, T0);
  await withState(config, (s) => Object.assign(s.jobs[0], { lease: new Date(T0).toISOString(), sending: new Date(T0).toISOString() }));
  await go(config, w, fake, T0 + 5 * MIN);
  assert.equal(fake.calls.sent.length, 0);
  assert.equal(readState(config).jobs[0].status, "failed");
});

test("two arrivals while one is waiting make one email", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  let up = false;
  const fake = fakeWork({ load: () => { if (!up) throw new Error("timeout"); return { tickets: [{ id: 1, title: "x", did: "closed" }] }; } });
  await arrive(config, T0);
  await go(config, w, fake, T0);
  await reportPing(config, 1, "leave", T0 + HOUR);
  await arrive(config, T0 + 2 * HOUR);
  up = true;
  await go(config, w, fake, T0 + 2 * HOUR);
  assert.equal(readState(config).jobs.length, 1);
  assert.equal(fake.calls.sent.length, 1);
});

test("the CLI's try prints a count and nothing else, and leaks nothing", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork();
  const said = await tryRule(config, 1, { now: T0, fetchFn: w.fetchFn, sendSummary: (c, o) => sendTicketSummary(c, { ...o, work: fake.work }) });
  assert.equal(said, "I emailed you your ticket summary: 1 ticket.");
  const again = await tryRule(config, 1, { now: T0 + MIN, fetchFn: w.fetchFn, sendSummary: (c, o) => sendTicketSummary(c, { ...o, work: fakeWork({ tickets: [] }).work }) });
  assert.equal(again, "Nothing new on tickets since your last summary, so I didn't send an email.");
  assert.equal(w.callsTo("https://ntfy.test").length, 0, "he heard it already");
  const lines = [];
  await run(["when", "recent"], { config, fetchFn: w.fetchFn, out: (s) => lines.push(s) });
  assert.doesNotMatch(everythingSaid(config, w, [said, again, ...lines]), new RegExp(SECRET));
});

test("first summary retried after midnight still covers the day he arrived", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const late = Date.parse("2026-12-29T03:30:00Z");       // Monday 10:30 PM
  let up = false;
  const fake = fakeWork({ load: () => { if (!up) throw Object.assign(new Error("Not connected yet"), { work: true, status: 401 }); return { tickets: [{ id: 1, title: "x", did: ["closed"] }] }; } });
  await arrive(config, late);
  await go(config, w, fake, late);
  up = true;
  await go(config, w, fake, late + 3 * HOUR);
  assert.equal(fake.calls.since[1], "2026-12-28T05:00:00.000Z");
  assert.match(fake.calls.sent[0].text, /^since Mon 12:00 AM\n/);
});

test("any failure while sending that isn't work.mjs's own check is never retried, whatever it says", async () => {
  for (const msg of ["socket is not connected", "after 'User can't sign in'", "502 while assigning id"]) {
    const config = await setup();
    const w = fakeWorld({ ntfy: () => ({}) });
    const fake = fakeWork({ send: () => { throw Object.assign(new Error(msg), { work: true, status: 502 }); } });
    await arrive(config, T0);
    for (const m of [0, 5, 60]) await go(config, w, fake, T0 + m * MIN);
    assert.equal(fake.calls.sent.length, 1, msg);
  }
});

test("a run that lost its job to another one doesn't send", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork({ load: async () => {
    await withState(config, (s) => { s.jobs[0].token = "someone else"; });
    return { tickets: [{ id: 1, title: "x", did: ["closed"] }] };
  } });
  await arrive(config, T0);
  await go(config, w, fake, T0);
  assert.equal(fake.calls.sent.length, 0);
  assert.equal(readState(config).jobs[0].token, "someone else");
});

test("deleting one reminder keeps the summary another one waits for", async () => {
  const config = await setup();
  await addRule(config, { event: "leave", place: "main building", action: { kind: "tickets" }, once: true }, T0);
  await arrive(config, T0);
  await reportPing(config, 1, "leave", T0 + HOUR);
  await removeRule(config, 1);
  assert.equal(readState(config).jobs.length, 1);
});

test("send it now needs no reminder; a used-up one doesn't matter", async () => {
  const config = testConfig();
  const w = fakeWorld({ ntfy: () => ({}) });
  const fake = fakeWork();
  const opts = { now: T0, fetchFn: w.fetchFn, sendSummary: (c, o) => sendTicketSummary(c, { ...o, work: fake.work }) };
  assert.equal(await sendTicketsNow(config, opts), "I emailed you your ticket summary: 1 ticket.");
});

test("with the real work.mjs and no mailbox: waits and says so", async () => {
  assert.deepEqual(await sendTicketSummary(testConfig(), { now: new Date(T0) }), { result: "not_connected" });
});

test("arriving every morning before the work: yesterday's tickets are in today's email", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const none = fakeWork({ tickets: [] }), some = fakeWork();
  const eight = Date.parse("2026-12-29T13:00:00Z");      // Tuesday 8 AM
  await arrive(config, eight);
  await go(config, w, none, eight);
  await reportPing(config, 1, "leave", eight + 9 * HOUR);
  await arrive(config, eight + 24 * HOUR);
  await go(config, w, some, eight + 24 * HOUR);
  assert.equal(some.calls.since[0], "2026-12-28T05:00:00.000Z", "from the day he asked, until an email goes out");
  assert.equal(some.calls.sent.length, 1);
});

test("a ticket whose email came late is in the next summary, once", async () => {
  const config = await setup();
  const w = fakeWorld({ ntfy: () => ({}) });
  const t = (id) => ({ id, title: `${SECRET} ${id}`, requester: "", state: "Closed", did: ["closed"], notes: [] });
  const trip = async (hours, fake) => {
    if (hours) await reportPing(config, 1, "leave", T0 + (hours - 1) * HOUR);
    await arrive(config, T0 + hours * HOUR);
    await go(config, w, fake, T0 + hours * HOUR);
    return fake.calls.sent;
  };
  assert.equal((await trip(0, fakeWork({ tickets: [t(1)] }))).length, 1);
  const second = await trip(2, fakeWork({ tickets: [], late: [t(1), t(2)] }));
  assert.equal(second.length, 1);
  assert.match(second[0].text, / 2$/);
  assert.doesNotMatch(second[0].text, / 1$/m);
  assert.equal((await trip(4, fakeWork({ tickets: [], late: [t(1), t(2)] }))).length, 0);
  assert.doesNotMatch(everythingSaid(config, w), new RegExp(SECRET));
});
