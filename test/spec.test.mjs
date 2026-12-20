import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupSpec, nameQueries, specSummary, upgradeSnapshot } from "../src/spec.mjs";

const n = (entered, extra = {}) => ({ entered, ...extra });
const SHEET = {
  hand: "right", thumb_mode: "fingertip", span_type: "cut_to_cut",
  middle_cut_to_cut: n("4 15/32"), ring_cut_to_cut: n("4 17/32"),
  finger_grips: "grips", middle_grip_size: n("25/32"), ring_grip_size: n("49/64"),
  middle_hole: n("31/32"), ring_hole: n("31/32"),
  middle_fr_pitch: n("1/8", { dir: "forward" }), middle_lateral_pitch: n("1/16", { dir: "left" }),
  thumb_hole: n("1 1/32"), thumb_od: n("1 5/32"), thumb_fr_pitch: n("1/4", { dir: "reverse" }), thumb_lateral_pitch: n("0", { dir: "none" }),
  bridge: n("1/4"),
};

test("a sheet becomes one spoken line with the numbers as entered", () => {
  assert.equal(specSummary({ name: "Joe Sutton", snapshot: SHEET, saved: "2026-11-02" }),
    "Joe Sutton, right-handed fingertip (saved 2026-11-02). Span cut to cut M 4 15/32, R 4 17/32. " +
    "Middle grip 25/32, hole 31/32, pitch 1/8 fwd, 1/16 lat left. Ring grip 49/64, hole 31/32. " +
    "Thumb hole 1 1/32, slug 1 5/32, pitch 1/4 rev, 0 lat. Bridge 1/4.");
});

test("old sheets keep their span under the span type they were", () => {
  const s = upgradeSnapshot({ span_type: "full_span", middle_cut_to_cut: n("5"), ring_cut_to_cut: n("5 1/8") });
  assert.equal(s.middle_full_span.entered, "5");
  assert.equal(s.middle_cut_to_cut, null);
});

test("names: whole, then last, then first", () => {
  assert.deepEqual(nameQueries("Joe  Sutton"), ["Joe Sutton", "Sutton", "Joe"]);
});

function speccyFake(customers, sheets) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method });
    const u = new URL(url);
    const json = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (u.pathname.endsWith("/rpc/search_customers")) {
      const q = JSON.parse(init.body).p_query.toLowerCase();
      return json(customers.filter((c) => q.split(" ").every((w) => c.name.toLowerCase().includes(w))));
    }
    if (u.pathname.endsWith("/fits")) {
      const id = u.searchParams.get("customer_id").slice(3);
      return json(sheets[id] ? [{ current_revision_id: `rev-${id}` }] : []);
    }
    if (u.pathname.endsWith("/fit_revisions")) {
      const id = u.searchParams.get("id").slice(7);
      return json([{ snapshot: sheets[id], created_at: "2026-11-02T10:00:00Z" }]);
    }
    return new Response("{}", { status: 404 });
  };
  return { fetchFn, calls };
}

test("lookup: finds by last name, asks when it's ambiguous, and only ever reads", async () => {
  const people = [
    { id: "1", name: "Joe Sutton", has_specs: true },
    { id: "2", name: "Amy Smith", has_specs: true },
    { id: "3", name: "Bob Smith", has_specs: true },
    { id: "4", name: "Cal Jones", has_specs: false },
  ];
  const f = speccyFake(people, { 1: SHEET });
  assert.match(await lookupSpec({}, "Joseph Sutton", f.fetchFn), /^Joe Sutton, right-handed fingertip/);
  assert.equal(await lookupSpec({}, "Smith", f.fetchFn), "Which one: Amy Smith, Bob Smith?");
  assert.equal(await lookupSpec({}, "Cal Jones", f.fetchFn), "Cal Jones has no digital spec sheet yet.");
  assert.equal(await lookupSpec({}, "Nobody Here", f.fetchFn), "No bowler named Nobody Here in the spec sheets.");
  assert.ok(f.calls.every((c) => c.method === "GET" || c.url.endsWith("/rpc/search_customers")), "reads only");
});
