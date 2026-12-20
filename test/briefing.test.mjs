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

test("briefing asks both shops read-only, lists to-dos, and sends it to the phone", async () => {
  const asked = [];
  const pushed = [];
  const w = fakeWorld({
    shop: (body) => { asked.push(body); return { say: body.location === "Valley" ? "Mike at 3." : "Closed today.", done: true }; },
    ntfy: (body, headers) => { pushed.push({ body, title: headers.Title }); return {}; },
  });
  const config = testConfig();
  w.db.prepare("INSERT INTO todos (uid, title, due, important, done, created_at, updated_at) VALUES ('a', 'Order tape', '2026-12-20', 0, 0, 0, 0)").run();
  const text = await sendBriefing(config, { now: new Date("2026-12-20T12:30:00Z"), fetchFn: w.fetchFn });
  assert.equal(text, "Good morning. It's Sunday, December 20.\nValley: Mike at 3.\nSouth Side: Closed today.\nDue today: Order tape.");
  assert.deepEqual(asked.map((b) => b.location).sort(), ["South Side", "Valley"]);
  assert.ok(asked.every((b) => /don't change anything/.test(b.text)));
  assert.deepEqual(pushed, [{ body: text, title: "EDITH morning briefing" }]);
  pushed.length = 0;
  await buildBriefing(config, { now: new Date("2026-12-20T12:30:00Z"), fetchFn: w.fetchFn });
  assert.equal(pushed.length, 0, "building alone sends nothing");
});
