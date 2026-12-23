import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBriefing, sendBriefing, todoLines } from "../src/briefing.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const t = (title, extra = {}) => ({ title, done: 0, important: 0, due: null, ...extra });

test("to-dos: overdue, due today, starred, each once", () => {
  const lines = todoLines([
    t("Old", { due: "2026-12-18" }),
    t("Now", { due: "2026-12-20", important: 1 }),
    t("Star", { important: 1 }),
    t("Later", { due: "2026-12-30" }),
    t("Finished", { due: "2026-12-19", done: 1 }),
  ], "2026-12-20");
  assert.deepEqual(lines, ["Overdue: Old.", "Due today: Now.", "Starred: Star."]);
  assert.deepEqual(todoLines([t("Later", { due: "2026-12-30" })], "2026-12-20"), ["Nothing due today; 1 open to-do."]);
});

test("briefing reads the schedule itself, lists to-dos, and sends it to the phone", async () => {
  const asked = [];
  const pushed = [];
  const w = fakeWorld({
    shopDb: (_body, _headers, url) => { asked.push(url); return [
      { customer_name: "Ann", service: "Plug", location: "Valley", appt_time: "11:00:00", completed: true },
      { customer_name: "Mike", service: "Drill", location: "Valley", appt_time: "15:30:00", completed: false },
      { customer_name: "Kyle", service: "", location: "Both", appt_time: null, completed: false },
    ]; },
    ntfy: (body, headers) => { pushed.push({ body, title: headers.Title }); return {}; },
  });
  const config = testConfig();
  w.db.prepare("INSERT INTO todos (uid, title, due, important, done, created_at, updated_at) VALUES ('a', 'Order tape', '2026-12-20', 0, 0, 0, 0)").run();
  const text = await sendBriefing(config, { now: new Date("2026-12-20T12:30:00Z"), fetchFn: w.fetchFn });
  assert.equal(text, "Good morning. It's Sunday, December 20.\nValley: 3:30 Mike (Drill).\nSouth Side: nothing booked.\nEither shop: Kyle.\nDue today: Order tape.");
  assert.equal(asked.length, 1);
  assert.match(asked[0], /appt_date=eq\.2026-12-20/);
  assert.equal(w.callsTo("https://shop.test").length, 0, "the shop's assistant isn't asked");
  assert.deepEqual(pushed, [{ body: text, title: "EDITH morning briefing" }]);
  pushed.length = 0;
  await buildBriefing(config, { now: new Date("2026-12-20T12:30:00Z"), fetchFn: w.fetchFn });
  assert.equal(pushed.length, 0, "building alone sends nothing");
});

test("a schedule that can't be read is said, and the to-dos still come", async () => {
  const w = fakeWorld({ shopDb: () => new Response("no", { status: 503 }) });
  const text = await buildBriefing(testConfig(), { now: new Date("2026-12-20T12:30:00Z"), fetchFn: w.fetchFn });
  assert.match(text, /Shops: couldn't check \(the schedule said 503\)\.\nNothing due today/);
});
