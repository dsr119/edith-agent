import { test } from "node:test";
import assert from "node:assert/strict";
import { plain, toGlasses, GLASSES_MAX } from "../src/display.mjs";

test("markdown is stripped to plain text", () => {
  const s = plain("## Today\n\n**Mike** at 3pm, see [the board](https://x.y/z)\n* plug thumb\n```js\ncode()\n```\n`tag`");
  assert.equal(s, "Today\n\nMike at 3pm, see the board\n- plug thumb\n\ntag");
});

test("short answers pass through", () => {
  assert.equal(toGlasses("Booked Mike for Tuesday at 3."), "Booked Mike for Tuesday at 3.");
});

test("long answers are cut on a word, with an ellipsis, within the limit", () => {
  const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  const out = toGlasses(long);
  assert.ok(out.length <= GLASSES_MAX, `length ${out.length}`);
  assert.ok(out.endsWith("…"));
  assert.match(out, /word\d+…$/);
});
