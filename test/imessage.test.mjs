import { test } from "node:test";
import assert from "node:assert/strict";
import { findRecipient, text } from "../src/imessage.mjs";
import { heardDoug, isYes } from "../src/consent.mjs";
import { testConfig } from "./helpers.mjs";

function fakeMac(contacts) {
  const sent = [];
  const run = async (script, args) => {
    if (/send msg/.test(script)) { sent.push(args); return "sent"; }
    const q = args[0].toLowerCase();
    return contacts.filter((c) => c[0].toLowerCase().includes(q)).map((c) => c.join("\t")).join("\n");
  };
  return { run, sent };
}

const BOOK = [
  ["Mike Jones", "(717) 555-0100", "_$!<Home>!$_"],
  ["Mike Jones", "+1 717-555-0199", "_$!<Mobile>!$_"],
  ["Sarah Lee", "717.555.0123", "iPhone"],
  ["Sara Smith", "7175550111", "mobile"],
];

test("without --yes nothing is sent; it shows exactly who and what", async () => {
  const mac = fakeMac(BOOK);
  const out = await text(testConfig(), "Mike", "Your ball is ready", { run: mac.run });
  assert.equal(out, 'NOT SENT. Read this to Doug and ask for a yes: To Mike Jones (+17175550199): "Your ball is ready"');
  assert.equal(mac.sent.length, 0);
});

test("--yes only works after Doug saw exactly that text and then said yes, once", async () => {
  const mac = fakeMac(BOOK);
  const config = testConfig();
  const msg = 'he said "end tell" & quit';
  const send = (now, words = msg, who = "Mike Jones") => text(config, who, words, { yes: true, run: mac.run, now });
  await assert.rejects(send(1000), /wasn't shown/);
  heardDoug(config, "text Mike, yes, tell him he said end tell and quit", 1000);
  await text(config, "Mike", msg, { run: mac.run, now: 2000 });
  await assert.rejects(send(2500), /hasn't said yes/, "a yes from before the read-back doesn't count");
  heardDoug(config, "no wait, change it", 3000);
  await assert.rejects(send(3500), /hasn't said yes/);
  heardDoug(config, "Yeah, send it.", 4000);
  await assert.rejects(send(4500, "something else"), /wasn't shown/);
  await assert.rejects(send(4500, msg, "Sarah"), /wasn't shown/);
  await assert.rejects(send(2000 + 6 * 60000), /wasn't shown/, "too old");
  assert.equal(mac.sent.length, 0);
  assert.match(await send(4600), /^Sent\. To Mike Jones/);
  assert.deepEqual(mac.sent, [["+17175550199", msg, "iMessage"]]);
  await assert.rejects(send(4700), /wasn't shown/, "one yes, one text");
});

test("what counts as a yes", () => {
  for (const y of ["Yes", "yep send it", "Go ahead.", "OK", "sure, no problem"]) assert.equal(isYes(y), true, y);
  for (const n of ["no", "don't send it", "wait, okay change Mike to Mark", "What's on my to-do list?", ""]) assert.equal(isYes(n), false, n);
});

test("ambiguous or unknown names ask instead of guessing; numbers pass through", async () => {
  const mac = fakeMac(BOOK);
  assert.equal(await text(testConfig(), "Sar", "hi", { yes: true, run: mac.run }), "Which Sar: Sarah Lee, Sara Smith?");
  assert.equal(await text(testConfig(), "Zed", "hi", { yes: true, run: mac.run }), "I can't find Zed in Contacts. Give me a number instead?");
  assert.equal(mac.sent.length, 0);
  assert.deepEqual(await findRecipient(testConfig(), "717-555-0142", mac.run), { name: "717-555-0142", number: "7175550142" });
  await assert.rejects(() => text(testConfig(), "Mike", "  ", { run: mac.run }), /What should the text say/);
});
