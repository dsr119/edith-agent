import { test } from "node:test";
import assert from "node:assert/strict";
import { findRecipient, text } from "../src/imessage.mjs";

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
  const out = await text("Mike", "Your ball is ready", { run: mac.run });
  assert.equal(out, 'NOT SENT. Read this to Doug and ask for a yes: To Mike Jones (+17175550199): "Your ball is ready"');
  assert.equal(mac.sent.length, 0);
});

test("with --yes it sends once, to the mobile number, with the words as arguments", async () => {
  const mac = fakeMac(BOOK);
  const msg = 'he said "end tell" & quit';
  const out = await text("Mike Jones", msg, { yes: true, run: mac.run });
  assert.match(out, /^Sent\. To Mike Jones/);
  assert.deepEqual(mac.sent, [["+17175550199", msg]]);
});

test("ambiguous or unknown names ask instead of guessing; numbers pass through", async () => {
  const mac = fakeMac(BOOK);
  assert.equal(await text("Sar", "hi", { yes: true, run: mac.run }), "Which Sar: Sarah Lee, Sara Smith?");
  assert.equal(await text("Zed", "hi", { yes: true, run: mac.run }), "I can't find Zed in Contacts. Give me a number instead?");
  assert.equal(mac.sent.length, 0);
  assert.deepEqual(await findRecipient("717-555-0142", mac.run), { name: "717-555-0142", number: "7175550142" });
  await assert.rejects(() => text("Mike", "  ", { run: mac.run }), /What should the text say/);
});
