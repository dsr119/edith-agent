// Work Tickets: Doug's IU19 helpdesk tickets. The helpdesk's email is
// forwarded to a mailbox of its own (only for this), which the Mac reads over
// IMAP. The glasses app (ProShopAppV1C g2, src/work/) shows the list; the
// location reminders email Doug what he did.
//
// These rules were promised to IU19. Don't relax them:
//   - Only that one mailbox, read-only (EXAMINE): nothing is marked, moved or
//     deleted. Only mail whose original sender is the helpdesk is used.
//   - It is NOT one of `edith mail`'s accounts: that pipeline sends email to an
//     AI model. Neither command accepts the other's address.
//   - Ticket text (titles, requesters, notes) never goes to an AI model,
//     OpenClaw, ntfy, Supabase or the D1 audit log, and is never written to disk
//     or to bridge.log. It lives in this process's memory only. Audit entries
//     carry the ticket number and the outcome, nothing else. Errors made here
//     never quote a server's or an email's text (WorkError, below).
//   - On disk: the mailbox password in config.json (0600); checked-off ticket
//     numbers with times in ~/.edith/work.json (0600, written atomically).
//   - The summary email goes only to config.work.summaryTo, an @iu19.org
//     address. Nothing here takes a recipient from a caller, or retries a send.
//   - No replies to tickets for now: the new address isn't Doug's IU19 one.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audit } from "./audit.mjs";
import { buildTodo, maskSecrets, noteTime, openTodo, parseTicketEmail } from "./work-tickets.mjs";

const SOURCE_MAX = 300_000;      // real tickets carry 2-13 MB attachments; the text part comes first
const NEWEST = 500;              // emails read at most
const CACHE_MS = 60_000;
const KEEP = 500;                // ticket numbers kept in the check-off log
export const SUBJECT_MAX = 200;
export const TEXT_MAX = 20000;
export const NOT_CONNECTED = "Not connected yet: run edith work connect on the Mac";

/**
 * Every error this file makes. Its message is written here, never copied from
 * a mail server or an email, so it is safe to show and to audit.
 */
export class WorkError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; this.work = true; }
}

/** What may go into the audit log for an error: our own words, or nothing specific. */
export const safeError = (err) => (err?.work ? err.message : "unexpected error");

// ---------------------------------------------------------------------------
// Settings and the small file on disk
// ---------------------------------------------------------------------------

const DEFAULTS = { address: "", host: "", password: "", me: "dsmith@iu19.org", myName: "Doug Smith", helpdesk: "helpdesk@iu19.org", summaryTo: "dsmith@iu19.org", days: 30 };
const lower = (s) => String(s || "").trim().toLowerCase();
const EMAIL = /^[^\s'"<>@]+@[^\s'"<>@]+\.[a-z]{2,}$/i;

export function settings(config) {
  const w = { ...DEFAULTS, ...(config.work || {}) };
  const s = {
    address: lower(w.address), host: lower(w.host), password: String(w.password || ""),
    me: lower(w.me), myName: String(w.myName || "").trim(), helpdesk: lower(w.helpdesk), summaryTo: lower(w.summaryTo),
    days: Math.min(Math.max(Math.round(Number(w.days) || 30), 1), 90),
  };
  if (!s.address || !s.password || !s.host) return null;
  for (const k of ["address", "me", "helpdesk"]) if (!EMAIL.test(s[k])) throw new WorkError(`work.${k} must be one email address`, 400);
  return s;
}

const storeFile = (config) => join(config.home, "work.json");

export function readStore(config) {
  try {
    const raw = JSON.parse(readFileSync(storeFile(config), "utf8"));
    return { checked: raw.checked && typeof raw.checked === "object" ? raw.checked : {} };
  } catch {
    return { checked: {} };
  }
}

function newest(log) {
  const out = {};
  for (const id of Object.keys(log).map(Number).filter(Number.isInteger).sort((a, b) => b - a).slice(0, KEEP)) out[id] = String(log[id]);
  return out;
}

// One write at a time, so two presses can't lose each other's change.
let writing = Promise.resolve();
function changeStore(config, change) {
  const next = writing.then(() => {
    const val = change(readStore(config));
    const clean = { checked: newest(val.checked || {}) };
    mkdirSync(config.home, { recursive: true });
    const tmp = `${storeFile(config)}.${process.pid}.new`;
    writeFileSync(tmp, JSON.stringify(clean), { mode: 0o600 });
    renameSync(tmp, storeFile(config));
    return clean;
  });
  writing = next.catch(() => {});
  return next;
}

/** Changes config.json's work section, the same way `edith mail add` saves accounts. */
export function editWork(config, change) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(config.path, "utf8")); } catch (err) { if (err.code !== "ENOENT") throw err; }
  raw.work = change(raw.work || {});
  mkdirSync(config.home, { recursive: true });
  const tmp = `${config.path}.new`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, config.path);
  config.work = { ...DEFAULTS, ...raw.work };
}

// ---------------------------------------------------------------------------
// The mailbox (imapflow). Tests pass their own `box` instead.
// ---------------------------------------------------------------------------

/** imap.gmail.com -> smtp.gmail.com */
export const smtpHost = (imapHost) => String(imapHost).replace(/^imap\./i, "smtp.");

async function connected(s, work) {
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: s.host, port: 993, secure: true, auth: { user: s.address, pass: s.password }, logger: false,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 60000,
  });
  client.on("error", () => {});   // a dropped connection also rejects the call in progress
  try {
    await client.connect();
    return await work(client);
  } catch (err) {
    if (err?.work) throw err;
    if (err?.authenticationFailed) throw new WorkError("The work mailbox refused the password. Run edith work connect again.", 401);
    throw new WorkError("Couldn't read the work mailbox", 502);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/**
 * The real mailbox: { validity, messages: [{ uid, source }], spam }. Reads
 * only UIDs after `after` when the mailbox is the same (validity), else the
 * newest 500 since `since`. Counts helpdesk-looking mail in the Spam folder.
 */
export const imapBox = {
  async read(s, { validity, after = 0, since }) {
    return connected(s, async (client) => {
      await client.mailboxOpen("INBOX", { readOnly: true });
      const v = String(client.mailbox.uidValidity);
      const same = v === validity;
      let uids = (await client.search({ since }, { uid: true })) || [];
      if (same) uids = uids.filter((u) => u > after);
      uids = uids.sort((a, b) => a - b).slice(-NEWEST);
      const messages = [];
      if (uids.length) {
        for (const msg of await client.fetchAll(uids, { uid: true, source: { start: 0, maxLength: SOURCE_MAX } }, { uid: true })) {
          messages.push({ uid: msg.uid, source: msg.source });
        }
      }
      let spam = 0;
      const junk = (await client.list().catch(() => [])).find((b) => b.specialUse === "\\Junk");
      if (junk) {
        await client.mailboxOpen(junk.path, { readOnly: true });
        spam = ((await client.search({ since, or: [{ from: s.helpdesk }, { subject: "[[TIC #" }] }, { uid: true })) || []).length;
      }
      return { validity: v, full: !same, messages, spam };
    });
  },
  /** Proves the login: opens the inbox read-only. */
  async check(s) {
    return connected(s, async (client) => { await client.mailboxOpen("INBOX", { readOnly: true }); return true; });
  },
};

// ---------------------------------------------------------------------------
// Turning one email (either shape) into the helpdesk's original
// ---------------------------------------------------------------------------

const addr = (v) => lower(v?.value?.[0]?.address);
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).flatMap((x) => x.value || []).map((a) => lower(a.address || a.name)).filter(Boolean);
const htmlText = (html) => String(html || "").replace(/<(br|\/p|\/div|\/tr|\/h\d)[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const NY = "America/New_York";
export const nyDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: NY });
const pad = (n) => String(n).padStart(2, "0");

/** A wall-clock time in New York (where the forwards are written) as a Date. */
function nyTime(y, mo, d, h, mi) {
  for (const off of ["-05:00", "-04:00"]) {
    const t = new Date(`${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00${off}`);
    if (Number.isNaN(t.getTime())) return null;
    const back = t.toLocaleString("en-CA", { timeZone: NY, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    if (back.startsWith(`${y}-${pad(mo)}-${pad(d)}`) && back.endsWith(`${pad(h % 24)}:${pad(mi)}`)) return t;
  }
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** "Monday, December 14, 2026 10:06 AM" (Outlook) or "Mon, Dec 14, 2026 at 10:06 AM" (Gmail). */
export function forwardDate(s) {
  const m = String(s).match(/([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})(?:,| at)? (\d{1,2}):(\d{2})(?::\d{2})? ?([AP]M)?/i);
  if (!m) return null;
  const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
  if (!mo) return null;
  let h = Number(m[4]);
  if (m[6]) h = (h % 12) + (/p/i.test(m[6]) ? 12 : 0);
  return nyTime(Number(m[3]), mo, Number(m[2]), h, Number(m[5]));
}

// Outlook's text writes a linked address as "<a@b.org<mailto:a@b.org>>".
const unmailto = (s) => String(s || "").replace(/<mailto:[^>]*>/gi, "");
const people = (s) => unmailto(s).split(/[;,](?![^<]*>)/).map((p) => lower(p.match(/<([^>]+)>/)?.[1] ?? p.replace(/["']/g, ""))).filter(Boolean);

/** The quoted header of a forward: From, Sent/Date, To, Cc, Subject, then the original's body. */
export function forwardBlock(text) {
  const ls = unmailto(text).replace(/\r/g, "").split("\n");
  const limit = Math.min(ls.length, 40);
  for (let i = 0; i < limit; i++) {
    const from = ls[i].trim().match(/^\*?From:\*?\s*(.+)$/);
    if (!from) continue;
    const fields = { from: from[1].trim() };
    let j = i + 1;
    for (; j < ls.length && j < i + 12; j++) {
      const f = ls[j].trim().match(/^\*?(Sent|Date|To|Cc|Subject):\*?\s*(.*)$/i);
      if (!f) { if (!ls[j].trim() && fields.subject !== undefined) break; if (!ls[j].trim()) continue; break; }
      fields[f[1].toLowerCase() === "date" ? "sent" : f[1].toLowerCase()] = f[2].trim();
    }
    if (fields.subject === undefined) continue;
    return {
      from: lower(fields.from.match(/<([^>]+)>/)?.[1] ?? (fields.from.match(/\S+@\S+/)?.[0] || fields.from)).replace(/^mailto:/, ""),
      to: people(fields.to), cc: people(fields.cc), subject: fields.subject, sent: fields.sent ? forwardDate(fields.sent) : null,
      body: ls.slice(j).join("\n"),
    };
  }
  return null;
}

/**
 * One raw email to the helpdesk's original ({ subject, to, cc, date, text, messageId }),
 * or null when it isn't one. Shape (a): redirected, the helpdesk is the sender.
 * Shape (b): forwarded by Doug ("FW:"/"Fwd:"), the helpdesk is in the quoted header.
 */
export async function original(source, s) {
  const { simpleParser } = await import("mailparser");
  let m;
  try { m = await simpleParser(source, { skipImageLinks: true, skipHtmlToText: false }); } catch { return null; }
  const from = addr(m.from);
  const subject = String(m.subject || "");
  if (from === s.helpdesk) {
    return { subject, from, to: list(m.to), cc: list(m.cc), date: (m.date || new Date()).toISOString(), text: String(m.text || htmlText(m.html)), messageId: m.messageId || null };
  }
  if (from !== s.me || !/^\s*(re:\s*)?(fw|fwd):/i.test(subject)) return null;
  for (const text of [m.text, htmlText(m.html)]) {
    const b = forwardBlock(text);
    if (!b || b.from !== s.helpdesk) continue;
    return { subject: b.subject, from: b.from, to: b.to, cc: b.cc, date: (b.sent || m.date || new Date()).toISOString(), text: b.body, messageId: null };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Memory: the parsed events, and where the mailbox was read up to
// ---------------------------------------------------------------------------

const memory = new Map();
const mem = (config) => {
  if (!memory.has(config.home)) memory.set(config.home, { validity: null, lastUid: 0, byUid: new Map(), at: 0, loading: null, spam: 0 });
  return memory.get(config.home);
};

/** Forgets everything in memory (disconnect, and the tests). */
export function forget(config) { memory.delete(config.home); }

const dedupe = (events) => {
  const ids = new Set();
  const keys = new Set();
  const out = [];
  for (const e of events) {
    const key = `${e.id}|${e.kind}|${e.state}|${e.date}`;
    if ((e.messageId && ids.has(e.messageId)) || keys.has(key)) continue;
    if (e.messageId) ids.add(e.messageId);
    keys.add(key);
    out.push(e);
  }
  return out;
};

async function readMailbox(config, s, box, now) {
  const m = mem(config);
  const since = new Date(now.getTime() - s.days * 86400000);
  const got = await box.read(s, { validity: m.validity, after: m.lastUid, since });
  if (got.full || got.validity !== m.validity) { m.byUid = new Map(); m.lastUid = 0; }
  m.validity = got.validity;
  for (const msg of got.messages) {
    m.lastUid = Math.max(m.lastUid, Number(msg.uid) || 0);
    const o = await original(msg.source, s);
    const e = o && parseTicketEmail(o, [s.me, s.myName]);
    m.byUid.set(msg.uid, e || null);   // null: looked at, not a ticket
  }
  m.spam = Number(got.spam) || 0;
  m.at = Date.now();
}

/** The events, from memory for about a minute; `fresh` reads new mail now. One read at a time. */
async function loadEvents(config, { fresh = false, box = imapBox, now = new Date() } = {}) {
  const s = settings(config);
  if (!s) throw new WorkError(NOT_CONNECTED, 401);
  const m = mem(config);
  if (fresh || !m.at || Date.now() - m.at >= CACHE_MS) {
    if (!m.loading) m.loading = readMailbox(config, s, box, now).finally(() => { m.loading = null; });
    await m.loading;
  }
  const cutoff = new Date(now.getTime() - s.days * 86400000).toISOString();
  const events = dedupe([...m.byUid.values()].filter((e) => e && e.date >= cutoff).sort((a, b) => a.date.localeCompare(b.date)));
  return { events, at: m.at, spam: m.spam, s };
}

// ---------------------------------------------------------------------------
// What the glasses app and the reminders use
// ---------------------------------------------------------------------------

const shape = (t) => ({ id: t.id, title: t.title, state: t.state, requester: t.requester, type: t.type, mine: t.mine,
  note: t.note ? { author: t.note.author, date: t.note.date, text: t.note.text } : null, opened: t.opened, updated: t.updated, done: t.done });
const lists = (events, checked, now) => {
  const { mine, queue } = openTodo(buildTodo(events, checked), now);
  return { mine: mine.map(shape), queue: queue.map(shape) };
};
const spamNote = (n) => (n ? `${n} helpdesk email${n === 1 ? " is" : "s are"} in Spam` : undefined);

/**
 * The ticket list for the glasses: { connected, at, stale?, problem?, mine, queue }.
 * Not set up: connected false with a problem to show (not an error).
 * If a fresh read fails, the last list is served with stale: true.
 */
export async function appWork(config, { fresh = false, box = imapBox, now = new Date() } = {}) {
  let s;
  try { s = settings(config); } catch (err) { return { connected: false, problem: safeError(err), mine: [], queue: [] }; }
  if (!s) return { connected: false, problem: NOT_CONNECTED, mine: [], queue: [] };
  const m = mem(config);
  try {
    const { events, at, spam } = await loadEvents(config, { fresh, box, now });
    const problem = spamNote(spam);
    return { connected: true, at: new Date(at).toISOString(), ...(problem ? { problem } : {}), ...lists(events, readStore(config).checked, now) };
  } catch (err) {
    const problem = safeError(err);
    if (m.at) {
      const cutoff = new Date(now.getTime() - s.days * 86400000).toISOString();
      const events = dedupe([...m.byUid.values()].filter((e) => e && e.date >= cutoff).sort((a, b) => a.date.localeCompare(b.date)));
      return { connected: true, at: new Date(m.at).toISOString(), stale: true, problem, ...lists(events, readStore(config).checked, now) };
    }
    if (err.status === 401) return { connected: false, problem, mine: [], queue: [] };
    throw err;
  }
}

const ticketId = (id) => {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new WorkError("Which ticket? Send { id }.", 400);
  return n;
};

/** Checks a ticket off (or puts it back). Only the number and the time are kept. */
export async function checkOff(config, { id, undo = false } = {}, { now = new Date() } = {}) {
  const n = ticketId(id);
  if (!settings(config)) throw new WorkError(NOT_CONNECTED, 400);
  await changeStore(config, (cur) => {
    const checked = { ...cur.checked };
    if (undo) delete checked[n]; else checked[n] = now.toISOString();
    return { ...cur, checked };
  });
  return { ok: true, id: n, done: !undo };
}

const DID = ["checked off", "state changed", "closed"];
const same = (a, b) => lower(a) && lower(a) === lower(b);

/**
 * What I did on tickets since a time: { since, tickets: [{ id, title, requester, state, did, notes }] }.
 * did: "closed" or "state changed" (a state change made by myName, from the
 * head's From line), "checked off" (on the glasses). notes: Helpdesk notes
 * written in that time whose signature holds myName, oldest first. Reads new mail first, so it works
 * with the glasses app closed.
 */
export async function workSince(config, since, now = new Date(), { box = imapBox, until = null } = {}) {
  const from = new Date(since);
  if (Number.isNaN(from.getTime())) throw new WorkError("Since when? Send a date and time.", 400);
  const fromIso = from.toISOString();
  const end = (until ? new Date(until) : now).toISOString();
  const inRange = (t) => t && t >= fromIso && t < end;
  const { events, s } = await loadEvents(config, { fresh: true, box, now });
  const store = readStore(config);
  const tickets = new Map(buildTodo(events, store.checked).map((t) => [t.id, { t, did: new Set(), notes: new Map() }]));
  for (const [id, at] of Object.entries(store.checked)) if (inRange(at)) tickets.get(Number(id))?.did.add("checked off");
  const name = lower(s.myName);
  for (const e of events) {
    const x = tickets.get(e.id);
    if (!x) continue;
    // The history, not just the newest note: closing a ticket adds its own note on top of mine.
    // Told apart by time, since each email spaces the same note a little differently.
    for (const n of e.notes) {
      const at = noteTime(n.date);
      if (name && n.email === s.helpdesk && inRange(at) && lower(n.text).includes(name)) x.notes.set(at, n.text);
    }
    if (!inRange(e.date)) continue;
    // Also under an "Automatic reply" subject: the head still names who changed the state.
    if (same(e.actor, s.myName)) {
      if (e.kind === "closed") x.did.add("closed");
      else if (e.kind === "updated") x.did.add("state changed");
    }
  }
  const out = [...tickets.values()]
    .filter((x) => x.did.size || x.notes.size)
    .sort((a, b) => a.t.id - b.t.id)
    .map(({ t, did, notes }) => ({ id: t.id, title: t.title, requester: t.requester, state: t.state, did: DID.filter((d) => did.has(d)),
      notes: [...notes].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text) }));
  return { since: fromIso, tickets: out };
}

/** Midnight at the start of a New York day, as a Date. */
export function nyMidnight(date) {
  const m = String(date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const t = m && nyTime(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0);
  if (!t) throw new WorkError("Send the date as YYYY-MM-DD", 400);
  return t;
}

/** A New York day's ticket work (today by default). */
export async function workDay(config, dateNY = nyDate(), now = new Date(), opts = {}) {
  const start = nyMidnight(dateNY);
  const until = nyMidnight(nyDate(new Date(start.getTime() + 36 * 3600000)));
  return workSince(config, start, now, { ...opts, until: until < now ? until : now });
}

/** The email Doug gets: written by plain code, no AI. */
export function ticketSummary(tickets, sinceLabel) {
  const label = String(sinceLabel || "today").trim();
  const n = tickets.length;
  const subject = `Tickets ${label}: ${n ? `${n} ticket${n === 1 ? "" : "s"}` : "nothing yet"}`.slice(0, SUBJECT_MAX);
  if (!n) return { subject, text: `No ticket work found ${label}.\n` };
  const blocks = tickets.map((t) => {
    const head = `#${t.id} ${maskSecrets(t.title)}${t.requester ? ` (${t.requester})` : ""}, now ${t.state}`;
    const did = t.did.length ? `\n  Did: ${t.did.join(", ")}` : "";
    const notes = t.notes.length ? `\n  Your notes:\n${t.notes.map((x) => `  - ${maskSecrets(x).replace(/\n+/g, "\n    ")}`).join("\n")}` : "";
    return head + did + notes;
  });
  const text = `Ticket work ${label}:\n\n${blocks.join("\n\n")}\n`;
  return { subject, text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 20)}\n[cut, too long]\n` : text };
}

/** SMTP through the work mailbox (nodemailer, port 465, TLS). Tests pass their own. */
export async function smtpTransport(s) {
  const { default: nodemailer } = await import("nodemailer");
  return nodemailer.createTransport({ host: smtpHost(s.host), port: 465, secure: true, auth: { user: s.address, pass: s.password },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
}

/**
 * Emails Doug at config.work.summaryTo, which must be an @iu19.org address.
 * Takes no recipient. Never retried. The audit records only "sent" or "failed".
 */
export async function sendSelf(config, { subject, text } = {}, { transport = smtpTransport, fetchFn = fetch } = {}) {
  const started = Date.now();
  let outcome = "failed";
  try {
    const s = settings(config);
    if (!s) throw new WorkError(NOT_CONNECTED, 400);
    if (!EMAIL.test(s.summaryTo) || !s.summaryTo.endsWith("@iu19.org")) throw new WorkError("work.summaryTo must be your @iu19.org address", 400);
    const subj = String(subject ?? "").replace(/\s+/g, " ").trim();
    const body = String(text ?? "");
    if (!subj || subj.length > SUBJECT_MAX) throw new WorkError(`A subject is 1 to ${SUBJECT_MAX} characters`, 400);
    if (!body.trim() || body.length > TEXT_MAX) throw new WorkError(`The text is 1 to ${TEXT_MAX} characters`, 400);
    const t = await transport(s);
    try {
      await t.sendMail({ from: s.address, to: s.summaryTo, subject: subj, text: body });
    } catch (err) {
      if (/ETIMEDOUT|ESOCKET|ECONNRESET/.test(String(err?.code))) throw new WorkError("No answer from the mail server: it may have been sent, check your inbox before sending again", 504);
      throw new WorkError(`Sending failed${Number.isInteger(err?.responseCode) ? ` (the mail server said ${err.responseCode})` : ""}`, 502);
    } finally {
      t.close?.();
    }
    outcome = "sent";
    return { ok: true, to: s.summaryTo };
  } finally {
    await audit(config, { source: "work", kind: "tool", name: "work email me", input: null, output: outcome,
      ok: outcome === "sent", ms: Date.now() - started }, fetchFn).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Connecting, at the Mac: `edith work connect <address> [--host]`
// ---------------------------------------------------------------------------

/** Tries the login, then saves the mailbox in config.json. Refuses `edith mail`'s accounts. */
export async function connect(config, { address, host, password }, { box = imapBox, hostFor } = {}) {
  const user = lower(address);
  if (!EMAIL.test(user)) throw new WorkError(`"${address}" isn't an email address`, 400);
  if ((config.mail?.accounts || []).some((a) => lower(a.user) === user)) {
    throw new WorkError(`${user} is one of edith mail's accounts, whose email goes to an AI model. Use a mailbox only for helpdesk email.`, 400);
  }
  if (!password) throw new WorkError("No password was entered", 400);
  let server = lower(host);
  if (!server) {
    try { server = await hostFor(user); } catch (err) { throw new WorkError(String(err.message).slice(0, 200), 400); }
  }
  // Google shows app passwords in four groups with spaces that aren't part of it.
  const pass = server === "imap.gmail.com" ? password.replace(/\s+/g, "") : password;
  const s = settings({ ...config, work: { ...(config.work || {}), address: user, host: server, password: pass } });
  await box.check(s);
  editWork(config, (w) => ({ ...w, address: user, host: server, password: pass }));
  forget(config);
  return `${user} is connected (read-only). Helpdesk email forwarded there shows on the glasses.`;
}

/** Forgets the mailbox's password. Checked-off numbers stay, so the list doesn't come back. */
export function disconnect(config) {
  forget(config);
  editWork(config, (w) => { const { address: _a, host: _h, password: _p, ...rest } = w; return rest; });
  return "The work mailbox is disconnected and its password is gone from this Mac.";
}

/** One line for `edith work status`, with no ticket text. */
export async function status(config, { box = imapBox, now = new Date() } = {}) {
  let s;
  try { s = settings(config); } catch (err) { return safeError(err); }
  if (!s) return NOT_CONNECTED;
  const r = await appWork(config, { fresh: true, box, now });
  const head = `Reading ${s.address} (${s.host}), read-only.`;
  if (!r.connected) return `${head} ${r.problem}`;
  return `${head} ${r.mine.length} mine open, ${r.queue.length} new unassigned. ${Object.keys(readStore(config).checked).length} checked off on record.` +
    `${r.problem ? ` ${r.problem}.` : ""}`;
}
