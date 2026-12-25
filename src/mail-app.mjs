// The Email app and the Alerts list on the glasses (ProShopAppV1C g2):
//
//   GET /app/mail   the last two days of email the Mac has sorted, urgent first
//
// Only what `edith mail check` already keeps: who it's from, the subject and
// a one-line summary written by the model with no tools. Junk is left out.
// Read-only, like the rest of email: nothing is marked read or sent.
import { recentMail } from "./mail.mjs";

const MAX = 25;

export function appMail(config, now = new Date()) {
  const accounts = config.mail?.accounts?.length || 0;
  if (!accounts) return { accounts: 0, items: [] };
  const items = recentMail(config, { hours: 48, now }).slice(0, MAX).map((i) => ({
    n: i.n, from: String(i.from || "").replace(/\s*<[^>]*>\s*$/, "") || "someone", subject: i.subject || "",
    summary: i.summary || "", urgent: i.level === "urgent", account: i.account, at: i.at,
  }));
  return { accounts, items, at: now.toISOString() };
}
