import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../bin/edith.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

async function cli(config, w, ...argv) {
  const lines = [];
  const code = await run(argv, { config, fetchFn: w.fetchFn, out: (s) => lines.push(s) });
  return { code, text: lines.join("\n") };
}

test("to-do list: add, list, edit, done, undo, delete", async () => {
  const config = testConfig();
  const w = fakeWorld();
  let r = await cli(config, w, "todo", "add", "Order", "thumb", "tape", "--due", "2026-12-22", "--tag", "shop, #IU19");
  assert.equal(r.code, 0);
  assert.equal(r.text, "Added #1: Order thumb tape (due 2026-12-22)");
  assert.equal(w.db.prepare("SELECT tags FROM todos WHERE id = 1").get().tags, '["shop","iu19"]');
  assert.match(w.db.prepare("SELECT uid FROM todos WHERE id = 1").get().uid, /^[a-z0-9]{10,}$/, "a Punchlist-style id");
  await cli(config, w, "todo", "add", "Call", "Mike");

  r = await cli(config, w, "todo", "list");
  assert.equal(r.text, "#1 Order thumb tape (due 2026-12-22) #shop #iu19\n#2 Call Mike");
  r = await cli(config, w, "todo", "list", "--tag", "shop");
  assert.equal(r.text, "#1 Order thumb tape (due 2026-12-22) #shop #iu19");

  r = await cli(config, w, "todo", "edit", "2", "--title", "Call Mike Smith", "--important");
  assert.equal(r.text, "Updated #2: Call Mike Smith");
  r = await cli(config, w, "todo", "list");
  assert.match(r.text, /^#2 \* Call Mike Smith/, "starred first");
  r = await cli(config, w, "todo", "list", "--important");
  assert.equal(r.text, "#2 * Call Mike Smith");

  await cli(config, w, "todo", "done", "1");
  assert.ok(w.db.prepare("SELECT completed_at FROM todos WHERE id = 1").get().completed_at);
  r = await cli(config, w, "todo", "list");
  assert.doesNotMatch(r.text, /thumb tape/);
  r = await cli(config, w, "todo", "list", "--all");
  assert.match(r.text, /#1 Order thumb tape .*\[done\]/);
  await cli(config, w, "todo", "undo", "1");
  assert.equal(w.db.prepare("SELECT completed_at FROM todos WHERE id = 1").get().completed_at, null);

  r = await cli(config, w, "todo", "delete", "2");
  assert.equal(r.text, "Deleted #2");
  r = await cli(config, w, "todo", "delete", "2");
  assert.equal(r.code, 1);
  assert.equal(r.text, "Error: No to-do #2");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM todos").get().n, 2, "deletes are soft");
});

test("projects: add, subtasks, move, list", async () => {
  const config = testConfig();
  const w = fakeWorld();
  let r = await cli(config, w, "project", "add", "SSD", "Swap", "--status", "todo");
  assert.equal(r.text, "Added project #1: SSD Swap [todo]");
  await cli(config, w, "project", "add", "Proshop", "Website");
  r = await cli(config, w, "todo", "add", "Buy", "the", "SSD", "--project", "ssd");
  assert.equal(r.text, "Added #1: Buy the SSD to SSD Swap");
  await cli(config, w, "todo", "done", "1");

  r = await cli(config, w, "project", "list");
  assert.equal(r.text, "#1 SSD Swap [todo] 1/1\n#2 Proshop Website [backlog]");
  r = await cli(config, w, "project", "move", "proshop", "website", "in progress");
  assert.equal(r.text, "Moved #2 Proshop Website to doing");
  r = await cli(config, w, "project", "list", "--status", "doing");
  assert.equal(r.text, "#2 Proshop Website [doing]");
  r = await cli(config, w, "todo", "list", "--project", "#1", "--all");
  assert.match(r.text, /Buy the SSD \(SSD Swap\) \[done\]/);
  r = await cli(config, w, "project", "move", "nope", "doing");
  assert.equal(r.text, 'Error: No project matching "nope"');
});

test("every command is audited, failures included", async () => {
  const config = testConfig();
  const w = fakeWorld({ shop: () => ({ done: true, say: "Booked." }) });
  await cli(config, w, "shop", "book Mike Tuesday at 3");
  await cli(config, w, "todo", "done", "99");
  const rows = w.auditRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "shop");
  assert.equal(rows[0].output, "Booked.");
  assert.equal(rows[0].ok, 1);
  assert.match(rows[0].input, /book Mike Tuesday at 3/);
  assert.equal(rows[1].name, "todo done");
  assert.equal(rows[1].ok, 0);
  assert.equal(rows[1].error, "No to-do #99");

  const log = await cli(config, w, "log", "--errors");
  assert.match(log.text, /todo done FAILED/);
  assert.doesNotMatch(log.text, /Booked/);
});

test("when D1 is down the work still happens and the log goes to a file", async () => {
  const config = testConfig();
  const w = fakeWorld({ shop: () => ({ done: true, say: "Booked." }) });
  w.setD1Down(true);
  const r = await cli(config, w, "shop", "book Mike");
  assert.equal(r.code, 0);
  assert.equal(r.text, "Booked.");
  const saved = readFileSync(join(config.home, "audit-fallback.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, "shop");
  assert.match(saved[0].error, /D1 is down/);
});

test("shop questions tell the agent to come back with the answer", async () => {
  const w = fakeWorld({ shop: () => ({ done: false, say: "Which Mike?", state: "S" }) });
  const r = await cli(testConfig(), w, "shop", "book Mike");
  assert.match(r.text, /^Which Mike\?\n\(EDITH is waiting for an answer/);
});

test("notify posts to the ntfy topic", async () => {
  const got = [];
  const w = fakeWorld({ ntfy: (body, headers, url) => { got.push({ body, headers, url }); return {}; } });
  const r = await cli(testConfig(), w, "notify", "Mike's ball is drilled", "--title", "Shop");
  assert.equal(r.text, "Sent.");
  assert.equal(got[0].url, "https://ntfy.test/edith-topic");
  assert.equal(got[0].body, "Mike's ball is drilled");
  assert.equal(got[0].headers.Title, "Shop");
});

test("check reports what's missing", async () => {
  const w = fakeWorld();
  const r = await cli(testConfig({ proshop: { secret: "" }, ntfy: { topic: "" } }), w, "check");
  assert.match(r.text, /ProShop password: MISSING/);
  assert.match(r.text, /ntfy topic: MISSING/);
  assert.match(r.text, /D1: ok \(0 to-dos, 0 log rows\)/);
});

test("prices survive: words on stdin arrive whole, and a gap the shell left is refused", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const lines = [];
  const code = await run(["todo", "add", "-"], { config, fetchFn: w.fetchFn, out: (s) => lines.push(s), stdin: () => "Bill Mike $35 drill, $5 grips\n" });
  assert.equal(code, 0);
  assert.equal(lines[0], "Added #1: Bill Mike $35 drill, $5 grips");
  for (const eaten of [" drill,  pair of grips", "a standard  drilling", "the ball was , I think"]) {
    const r = await cli(config, w, "shop", eaten);
    assert.equal(r.code, 1);
    assert.match(r.text, /Nothing was done/);
  }
});

test("places and place reminders from the command line print names, never spots", async () => {
  const config = testConfig();
  const w = fakeWorld();
  let r = await cli(config, w, "place", "add", "Main", "building", "--alias", "IU,the office");
  assert.equal(r.text, "Added Main building.");
  r = await cli(config, w, "when", "arrive", "the office", "tickets");
  assert.match(r.text, /^Set, #1: every time you get to Main building, I'll email you what you did on tickets\. EDITH can't notice/);
  r = await cli(config, w, "when", "leave", "IU", "remind", "Lock", "up", "--days", "weekdays");
  assert.match(r.text, /^Set, #2: next time you leave Main building, Monday to Friday, I'll remind you: "Lock up"\./);
  r = await cli(config, w, "when", "arrive", "IU", "remind", "x", "--once", "--every");
  assert.equal(r.code, 1);
  r = await cli(config, w, "when", "arrive", "IU", "email", "mike");
  assert.match(r.text, /can only remind you/);
  r = await cli(config, w, "place", "delete", "IU");
  assert.equal(r.text, "Error: Main building has reminders #1 and #2. Delete those first.");
  r = await cli(config, w, "place");
  assert.equal(r.text, "Main building (also: IU, the office): no spot saved, no iPhone Shortcut yet");
  r = await cli(config, w, "place", "here", "IU");
  assert.match(r.text, /I don't know where you are right now/);
  r = await cli(config, w, "when", "pause", "2");
  assert.equal(r.text, "Paused #2.");
  r = await cli(config, w, "when");
  assert.match(r.text, /^#1: every time .*\n#2 \(paused\): next time/);
});
