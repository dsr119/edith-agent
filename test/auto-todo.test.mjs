import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { MAX_PER_CHECK, addSuggested, openTitles } from "../src/auto-todo.mjs";
import { checkMail } from "../src/mail.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const NOON = new Date("2026-12-23T17:00:00Z");
const s = (title, source = "text") => ({ source, title, notes: "From a text from Sam.", important: false });
const todos = (w) => w.db.prepare("SELECT title, tags, notes, important FROM todos WHERE deleted_at IS NULL ORDER BY id").all().map((r) => ({ ...r }));

test("a suggestion becomes one tagged to-do, never twice, and never more than a few at once", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const added = await addSuggested(config, [s("Order a 15 lb ball for Sam"), s("order a 15-lb ball for sam!")], { fetchFn: w.fetchFn, now: NOON });
  assert.deepEqual(added.map((a) => a.title), ["Order a 15 lb ball for Sam"]);
  assert.deepEqual(todos(w), [{ title: "Order a 15 lb ball for Sam", tags: '["from-text"]', notes: "From a text from Sam.", important: 0 }]);
  assert.equal((await addSuggested(config, [s("Order a 15 lb ball for Sam")], { fetchFn: w.fetchFn, now: NOON })).length, 0, "already open");
  assert.deepEqual(await openTitles(config, w.fetchFn), ["Order a 15 lb ball for Sam"]);
  const many = Array.from({ length: 9 }, (_, i) => s(`Task ${i}`, "email"));
  assert.equal((await addSuggested(config, many, { fetchFn: w.fetchFn, now: NOON })).length, MAX_PER_CHECK);
  assert.equal(todos(w).at(-1).tags, '["from-email"]');
  assert.ok(w.auditRows().some((r) => r.name === "todo add (suggested)"));
});

test("with D1 down a suggestion waits and is added once it's back; turned off, nothing is added", async () => {
  const config = testConfig();
  const w = fakeWorld();
  w.setD1Down(true);
  assert.deepEqual(await addSuggested(config, [s("Call Sam back about the drill")], { fetchFn: w.fetchFn, now: NOON }), []);
  assert.match(readFileSync(`${config.home}/suggested.json`, "utf8"), /Call Sam/);
  w.setD1Down(false);
  assert.equal((await addSuggested(config, [], { fetchFn: w.fetchFn, now: NOON })).length, 1);
  assert.equal((await addSuggested(config, [], { fetchFn: w.fetchFn, now: NOON })).length, 0);
  assert.equal(todos(w).length, 1);

  const off = testConfig({ todos: { fromTexts: false, fromEmail: true } });
  assert.deepEqual(await addSuggested(off, [s("Anything")], { fetchFn: w.fetchFn, now: NOON }), []);
  const noD1 = testConfig({ d1: { accountId: "" } });
  assert.deepEqual(await addSuggested(noD1, [s("Anything")], { fetchFn: w.fetchFn, now: NOON }), []);
  assert.equal(existsSync(`${noD1.home}/suggested.json`), false);
});

test("an email that asks for something adds a to-do once; junk never does; the sorter sees the open list", async () => {
  const A = { user: "a@gmail.com", host: "imap.gmail.com", password: "pw" };
  const config = testConfig({ mail: { accounts: [A] } });
  const w = fakeWorld({ ntfy: () => ({}) });
  let seen;
  const ask = async (_c, { content }) => {
    seen = JSON.parse(content);
    return JSON.stringify({ emails: seen.emails.map((m) => ({ id: m.id, level: m.subject === "Sale" ? "junk" : "normal", summary: m.subject,
      todo: m.subject === "Sale" ? "Buy the sale item" : seen.openTodos.includes("Send Pat the invoice") ? "" : "Send Pat the invoice" })) });
  };
  const mail = (uid, subject) => ({ uid, messageId: `<${uid}@x>`, from: "Pat", address: "pat@x.com", subject, at: "2026-12-23T16:50:00.000Z", text: "please" });
  const look = (list) => async () => ({ mark: { validity: "1", uid: 20 }, mail: list, skipped: 0 });
  await checkMail(config, { now: NOON, fetchFn: w.fetchFn, look: look([mail(1, "Invoice?"), mail(2, "Sale")]), ask });
  assert.deepEqual(todos(w).map((t) => [t.title, t.tags]), [["Send Pat the invoice", '["from-email"]']]);
  assert.match(todos(w)[0].notes, /read email 1/);
  await checkMail(config, { now: NOON, fetchFn: w.fetchFn, look: look([mail(3, "Re: Invoice?")]), ask });
  assert.deepEqual(seen.openTodos, ["Send Pat the invoice"]);
  assert.equal(todos(w).length, 1, "the follow-up in the same thread adds nothing");
});
