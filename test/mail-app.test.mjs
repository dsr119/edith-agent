import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appMail } from "../src/mail-app.mjs";
import { testConfig } from "./helpers.mjs";

test("the Email app gets the last two days, urgent first, no junk, and says when no account is set up", () => {
  const config = testConfig();
  assert.deepEqual(appMail(config), { accounts: 0, items: [] });
  config.mail.accounts = [{ user: "me@example.com" }];
  const now = new Date("2026-12-25T15:00:00Z");
  const at = (h) => new Date(now - h * 3600000).toISOString();
  writeFileSync(join(config.home, "mail.json"), JSON.stringify({ next: 5, accounts: {}, items: [
    { n: 1, from: "Old Co <a@x.com>", subject: "Old", summary: "old", level: "normal", at: at(60), account: "me@example.com" },
    { n: 2, from: "Shop Supplier <s@x.com>", subject: "Order", summary: "Your order shipped", level: "normal", at: at(2), account: "me@example.com" },
    { n: 3, from: "Spam <z@x.com>", subject: "Win", summary: "junk", level: "junk", at: at(1), account: "me@example.com" },
    { n: 4, from: "Bank <b@x.com>", subject: "Card", summary: "Card payment failed", level: "urgent", at: at(5), account: "me@example.com" },
  ] }));
  const out = appMail(config, now);
  assert.equal(out.accounts, 1);
  assert.deepEqual(out.items.map((i) => [i.n, i.from, i.urgent]), [[4, "Bank", true], [2, "Shop Supplier", false]]);
});
