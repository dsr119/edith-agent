import { test } from "node:test";
import assert from "node:assert/strict";
import { askShop, pickPlace } from "../src/shop.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

test("sends the shop password, words and location; keeps state until done", async () => {
  const config = testConfig();
  const seen = [];
  const replies = [
    { done: false, say: "Which Mike: Mike Smith or Mike Jones?", state: "S1" },
    { done: true, say: "Booked Mike Smith Tuesday at 3.", state: "S2" },
  ];
  const w = fakeWorld({ shop: (body, headers) => { seen.push({ body, headers }); return replies.shift(); } });

  const first = await askShop(config, { text: "book Mike Tuesday at 3", location: "south side" }, w.fetchFn);
  assert.equal(first.done, false);
  assert.match(first.say, /Which Mike/);
  assert.equal(seen[0].headers["x-alexa-secret"], "shop-pass");
  // The coming Tuesday's date goes along (not on a Tuesday, when the word is left alone).
  assert.match(seen[0].body.text, /^book Mike Tuesday at 3(?: \(Tuesday means \d{4}-\d\d-\d\d\))?$/);
  assert.deepEqual({ ...seen[0].body, text: "" }, { text: "", state: "", location: "South Side" });

  const second = await askShop(config, { text: "Smith" }, w.fetchFn);
  assert.equal(second.done, true);
  assert.equal(seen[1].body.state, "S1", "the follow-up carries the saved state");

  await askShop(config, { text: "what's on today" }, w.fetchFn).catch(() => {});
  assert.equal(seen[2].body.state, "", "a finished conversation leaves no state behind");
});

test("--new drops a half-finished conversation, and stale ones expire", async () => {
  const config = testConfig();
  const seen = [];
  const w = fakeWorld({ shop: (body) => { seen.push(body); return { done: false, say: "?", state: "OLD" }; } });
  const t0 = 1_000_000;
  await askShop(config, { text: "a" }, w.fetchFn, t0);
  await askShop(config, { text: "b", fresh: true }, w.fetchFn, t0 + 1000);
  assert.equal(seen[1].state, "");
  await askShop(config, { text: "c" }, w.fetchFn, t0 + 2000);
  assert.equal(seen[2].state, "OLD");
  await askShop(config, { text: "d" }, w.fetchFn, t0 + 2000 + 11 * 60 * 1000);
  assert.equal(seen[3].state, "", "older than 10 minutes is ignored");
});

test("errors are clear", async () => {
  const w = fakeWorld({ shop: () => new Response(JSON.stringify({ error: "Wrong password" }), { status: 401 }) });
  await assert.rejects(askShop(testConfig(), { text: "hi" }, w.fetchFn), /Wrong password/);
  await assert.rejects(askShop(testConfig({ proshop: { secret: "" } }), { text: "hi" }, w.fetchFn), /password isn't set/);
});

test("location names", () => {
  const c = testConfig();
  assert.equal(pickPlace("South Side", c), "South Side");
  assert.equal(pickPlace("southside", c), "South Side");
  assert.equal(pickPlace(undefined, c), "Valley");
  assert.equal(pickPlace("Mars", c), "Valley");
});
