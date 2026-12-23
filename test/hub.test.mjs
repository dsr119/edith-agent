import { test } from "node:test";
import assert from "node:assert/strict";
import { clearHubCache, credits, hubInfo, skyWord, weather } from "../src/hub.mjs";
import { handleApp } from "../src/app-api.mjs";
import { addTodo } from "../src/todo.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
const NOW = new Date("2026-12-23T15:00:00Z");

// A cost API that answers from a table of cents per day.
function costApi(perDay, calls = []) {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ u, headers: init.headers });
    if (init.headers["x-api-key"] !== "sk-ant-admin-test") return json(401, { error: { message: "invalid x-api-key" } });
    const from = u.searchParams.get("starting_at").slice(0, 10), to = u.searchParams.get("ending_at").slice(0, 10);
    const data = Object.entries(perDay).filter(([d]) => d >= from && d < to)
      .map(([d, c]) => ({ starting_at: `${d}T00:00:00Z`, ending_at: "x", group: {}, cost: { amount: String(c), currency: "USD" } }));
    return json(200, { data, has_more: false, next_page: null, data_refreshed_at: "2026-12-23T11:00:00Z" });
  };
}

test("without an Admin key, the hub says what to set up", async () => {
  clearHubCache();
  const c = await credits(testConfig(), async () => { throw new Error("no calls"); }, NOW);
  assert.equal(c.ready, false);
});

test("credits left = last top-up minus spend since then; also this month's spend", async () => {
  clearHubCache();
  const calls = [];
  const config = testConfig({ anthropic: { adminKey: "sk-ant-admin-test", topUpAmount: 50, topUpDate: "2026-10-01" } });
  // Older than the top-up doesn't count; 31-day windows are stitched together.
  const perDay = { "2026-09-30": 9999, "2026-10-01": 1000, "2026-11-15": 1234.5, "2026-12-01": 250, "2026-12-22": 15.25 };
  const c = await credits(config, costApi(perDay, calls), NOW);
  assert.equal(c.ready, true);
  assert.equal(c.spentSince, 25);          // 2499.75 cents
  assert.equal(c.left, 25);
  assert.equal(c.spentMonth, 2.65);        // 265.25 cents
  assert.equal(c.asOf, "2026-12-23T11:00:00Z");
  assert.ok(calls.length >= 3, "split into 31-day requests");
  for (const { u, headers } of calls) {
    assert.equal(u.pathname, "/v1/organizations/analytics/cost");
    assert.equal(headers["anthropic-beta"], "analytics-usage-cost-2026-08-24");
    assert.equal(u.searchParams.get("time_bucket_width"), "1d");
    assert.ok(Date.parse(u.searchParams.get("ending_at")) - Date.parse(u.searchParams.get("starting_at")) <= 31 * 86400000);
  }
  // Cached: a second look doesn't call again.
  const before = calls.length;
  await credits(config, costApi(perDay, calls), NOW);
  assert.equal(calls.length, before);
});

test("without a top-up date, only this month's spend shows", async () => {
  clearHubCache();
  const config = testConfig({ anthropic: { adminKey: "sk-ant-admin-test" } });
  const c = await credits(config, costApi({ "2026-12-02": 100 }), NOW);
  assert.equal(c.left, null);
  assert.equal(c.spentMonth, 1);
  assert.match(c.note, /top-up/);
});

test("a refused admin key says so", async () => {
  clearHubCache();
  const config = testConfig({ anthropic: { adminKey: "sk-ant-api-wrong", topUpAmount: 10, topUpDate: "2026-12-01" } });
  await assert.rejects(credits(config, costApi({}), NOW), /Admin key refused/);
});

test("weather from the phone's spot, else the Mac's setting, else none", async () => {
  clearHubCache();
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(new URL(url));
    return json(200, { current: { temperature_2m: 33.6, weather_code: 3 }, daily: { temperature_2m_max: [38.2], temperature_2m_min: [27.9], precipitation_probability_max: [20] } });
  };
  const w = await weather(testConfig(), { lat: "41.4091", lon: "-75.6624" }, fetchFn, NOW);
  assert.deepEqual(w, { temp: 34, sky: "Cloudy", high: 38, low: 28, rain: 20 });
  assert.equal(seen[0].searchParams.get("latitude"), "41.41");
  assert.equal(seen[0].searchParams.get("temperature_unit"), "fahrenheit");
  assert.equal(await weather(testConfig(), {}, fetchFn, NOW), null);
  await weather(testConfig({ weather: { lat: 40.6, lon: -75.5 } }), {}, fetchFn, NOW);
  assert.equal(seen.at(-1).searchParams.get("longitude"), "-75.5");
  assert.equal(skyWord(95), "Storms");
});

test("GET /app/hub: each part can fail alone", async () => {
  clearHubCache();
  const w = fakeWorld();
  const config = testConfig({ anthropic: { adminKey: "sk-ant-admin-test", topUpAmount: 20, topUpDate: "2026-12-01" } });
  await addTodo(config, { title: "Order thumb tape" }, w.fetchFn);
  const fetchFn = async (url, init) => String(url).startsWith("https://api.anthropic.com/") ? json(500, { error: { message: "Overloaded" } }) : w.fetchFn(url, init);
  const r = await handleApp({ config, method: "GET", path: "/app/hub", query: new URLSearchParams(), fetchFn });
  assert.equal(r.status, 200);
  assert.equal(r.json.todosOpen, 1);
  assert.equal(r.json.weather, null);
  assert.equal(r.json.credits.error, "Overloaded");
});
