// Work Tickets on the Mac, against a fake mailbox. Every ticket, name and
// address here is made up: this repo may be public.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTodo, maskSecrets, parseTicketEmail } from "../src/work-tickets.mjs";
import {
  appWork, checkOff, connect, disconnect, forget, forwardBlock, forwardDate, NOT_CONNECTED, nyMidnight, original,
  readStore, sendSelf, settings, smtpHost, status, ticketSummary, workDay, WorkError, workSince,
} from "../src/work.mjs";
import { addAccount } from "../src/mail.mjs";
import { handleApp } from "../src/app-api.mjs";
import { run } from "../bin/edith.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const ME = "pat.tech@example.org";
const NAME = "Pat Tech";
const HELPDESK = "helpdesk@example.org";
const BOX = "tickets-box@example.org";
const SUMMARY_TO = "summary-test@iu19.org";
const TEAM = [ME, "agent1@example.org", "agent2@example.org", "agent3@example.org", "agent4@example.org", "agent5@example.org"];
const FOOTER = "[newlogo.jpg]\n[Lansweeper.png]\nHelpdesk Solution\nPowered By Lansweeper";
const SECRET_NOTE = "Zebra-violet-42 is the made-up secret ticket text";

/** The body Lansweeper writes for one event. */
function helpdeskText({ id, event, requester = "Sample Teacher", actor = requester, note = "It won't turn on.", noteBy = "Helpdesk", noteEmail = HELPDESK }) {
  const line = event === "opened"
    ? `${actor} opened ticket ${id} under the type IT Support.\nWe would like to notify you and the other agents of your team that this ticket is currently unassigned.`
    : event === "Closed" ? `The state of ticket ${id} was set to Closed.`
      : `${actor} updated ticket ${id}. The state is currently set to ${event}.`;
  return ["### Everything above this line is added to your ticket ###", `From: ${actor}`, `User: ${requester}`, "Hi,", line,
    "To respond, answer to this email or log in to the helpdesk.", `From: ${noteBy} <${noteEmail}>`, "Date: Wed, 23 Dec 2026 08:38:54 (UTC -05:00)",
    note, FOOTER].join("\n");
}

const rfcDate = (iso) => new Date(iso).toUTCString().replace("GMT", "+0000");

/** A raw RFC 822 email. attach: bytes of a fake attachment after the text part. */
function raw({ from, to = [], cc = [], subject, at, text, html, messageId, attach = 0 }) {
  const head = [`From: ${from}`, `To: ${to.join(", ")}`, ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []), `Subject: ${subject}`,
    `Date: ${rfcDate(at)}`, ...(messageId ? [`Message-ID: <${messageId}>`] : []), "MIME-Version: 1.0"];
  const part = html ? ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", html]
    : ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", text];
  if (!attach) return [...head, ...part].join("\r\n");
  const b64 = Buffer.alloc(attach, 7).toString("base64").replace(/.{76}/g, "$&\r\n");
  return [...head, 'Content-Type: multipart/mixed; boundary="XX"', "", "--XX", ...part, "--XX",
    'Content-Type: image/png; name="photo.png"', "Content-Transfer-Encoding: base64", "", b64, "--XX--"].join("\r\n");
}

/** Shape (a): redirected, the helpdesk is the sender. */
function redirected(o) {
  const to = o.team || o.event === "opened" ? TEAM : [ME];
  return raw({ from: `IU19 Helpdesk <${HELPDESK}>`, to, subject: `${o.event === "opened" ? "" : "RE: "}[[TIC #${o.id}]] ${o.title}`, at: o.at,
    text: helpdeskText(o), messageId: o.messageId ?? `m-${o.id}-${o.at}@example.org`, attach: o.attach });
}

/** Shape (b): Doug forwarded it (Outlook's block), as plain text or HTML only. */
function forwarded(o, { html = false } = {}) {
  const sent = new Date(o.at).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
    .replace(" at ", " ");
  const subject = `${o.event === "opened" ? "" : "RE: "}[[TIC #${o.id}]] ${o.title}`;
  const to = (o.event === "opened" ? TEAM : [ME]).map((a) => (a === ME ? `${NAME} <${ME}>` : a)).join("; ");
  const lines = ["", "________________________________", `From: IU19 Helpdesk <${HELPDESK}<mailto:${HELPDESK}>>`, `Sent: ${sent}`, `To: ${to}`, `Subject: ${subject}`, "", ...helpdeskText(o).split("\n")];
  return raw({ from: `${NAME} <${o.outer || ME}>`, to: [BOX], subject: `FW: ${subject}`, at: new Date(Date.parse(o.at) + 60000).toISOString(),
    messageId: `fw-${o.id}-${o.at}@example.org`,
    ...(html ? { html: lines.map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`).join("\n") } : { text: lines.join("\n") }) });
}

const TICKETS = [
  { id: 3101, title: "Laptop won't power on", at: "2026-12-23T14:00:00Z", event: "opened" },
  { id: 3101, title: "Laptop won't power on", at: "2026-12-23T15:00:00Z", event: "In Progress", actor: NAME, note: `${SECRET_NOTE}\nThanks,\n${NAME}` },
  { id: 3102, title: "Room 12 projector", at: "2026-12-23T16:00:00Z", event: "opened", requester: "Test Person" },
  { id: 3090, title: "Printer offline", at: "2026-12-22T15:00:00Z", event: "In Progress", requester: "Office Staff" },
  { id: 3085, title: "Voicemail reset", at: "2026-12-23T13:00:00Z", event: "Closed", requester: "Another User", actor: NAME },
];

/** A fake read-only mailbox: messages by UID, cut to 300 KB like the real read. */
function fakeBox(sources, { validity = "1", spam = 0, password = "app pass" } = {}) {
  const box = {
    calls: [], validity, spam, items: sources.map((source, i) => ({ uid: i + 1, source })),
    add(source) { box.items.push({ uid: box.items.length + 1, source }); },
    async read(s, { validity: v, after }) {
      box.calls.push({ validity: v, after });
      const full = v !== box.validity;
      return { validity: box.validity, full, spam: box.spam,
        messages: box.items.filter((m) => full || m.uid > after).map((m) => ({ uid: m.uid, source: Buffer.from(m.source).subarray(0, 300000) })) };
    },
    async check(s) { if (s.password !== password) throw new WorkError("The work mailbox refused the password. Run edith work connect again.", 401); return true; },
  };
  return box;
}

function workConfig(overrides = {}) {
  const config = testConfig({ work: { address: BOX, host: "imap.example.org", password: "app pass", me: ME, myName: NAME, helpdesk: HELPDESK,
    summaryTo: SUMMARY_TO, days: 30, ...overrides } });
  forget(config);
  return config;
}

const NOW = new Date("2026-12-23T18:00:00Z");
const noTicketText = (s) => {
  const t = JSON.stringify(s);
  for (const bad of [SECRET_NOTE, "Laptop", "projector", "Sample Teacher", "Printer"]) assert.ok(!t.includes(bad), `found "${bad}" in ${t.slice(0, 300)}`);
};

test("the parser: every state sentence, out-of-office replies with a real event, passwords masked", () => {
  const base = { subject: "RE: [[TIC #3101]] Laptop", from: HELPDESK, to: [ME], cc: [], date: "2026-12-23T15:00:00Z" };
  let e = parseTicketEmail({ ...base, text: helpdeskText({ id: 3101, event: "Closed" }).replace("set to Closed", "set to In Progress") }, ME);
  assert.deepEqual([e.kind, e.state], ["updated", "In Progress"]);
  // An out-of-office reply that carries "set to Closed": the state counts, its subject and words don't.
  const auto = parseTicketEmail({ ...base, subject: "RE: Automatic reply: [[TIC #3101]] Out of office until Monday", date: "2026-12-23T16:00:00Z",
    text: helpdeskText({ id: 3101, event: "Closed", note: "I'm out of the office." }) }, ME);
  assert.deepEqual([auto.kind, auto.auto, auto.note], ["closed", true, null]);
  const t = buildTodo([parseTicketEmail({ ...base, text: helpdeskText({ id: 3101, event: "In Progress" }) }, ME), auto]);
  assert.deepEqual([t[0].title, t[0].state, t[0].done, t[0].note.text], ["Laptop", "Closed", true, "It won't turn on."]);
  // An out-of-office reply with no event line, and a person's own email with a ticket subject: ignored.
  assert.equal(parseTicketEmail({ ...base, subject: "Automatic reply: [[TIC #3101]] x", text: "I'm away." }, ME), null);
  assert.equal(parseTicketEmail({ ...base, text: "Hi, any news on this one?" }, ME), null);
  // Passwords in a note or title.
  e = parseTicketEmail({ ...base, subject: "RE: [[TIC #3101]] Reset, new pw: Tiger22", text: helpdeskText({ id: 3101, event: "In Progress", note: "Her password is Tiger22! and PIN=1234." }) }, ME);
  assert.equal(e.title, "Reset, new pw: ••••");
  assert.equal(e.note.text, "Her password is •••• and PIN=••••");
  assert.equal(maskSecrets("pin the poster up"), "pin the poster up");
  // Mine by name, when a forward lists people by name only.
  e = parseTicketEmail({ ...base, to: ["pat tech"], text: helpdeskText({ id: 3101, event: "In Progress" }) }, [ME, NAME]);
  assert.equal(e.toMe, true);
});

test("a forward's quoted header, Outlook and Gmail, with New York times", () => {
  assert.equal(forwardDate("Wednesday, December 23, 2026 10:00 AM").toISOString(), "2026-12-23T15:00:00.000Z");
  assert.equal(forwardDate("Wed, Dec 23, 2026 at 3:05 PM").toISOString(), "2026-12-23T20:05:00.000Z");
  assert.equal(forwardDate("Saturday, July 4, 2026 9:00 AM").toISOString(), "2026-07-04T13:00:00.000Z");
  const gmail = forwardBlock(["---------- Forwarded message ---------", `From: IU19 Helpdesk <${HELPDESK}>`, "Date: Wed, Dec 23, 2026 at 3:05 PM",
    "Subject: RE: [[TIC #3101]] Laptop", `To: ${NAME} <${ME}>, agent1@example.org`, "", "### Everything above this line is added to your ticket ###"].join("\n"));
  assert.deepEqual([gmail.from, gmail.to, gmail.subject], [HELPDESK, [ME, "agent1@example.org"], "RE: [[TIC #3101]] Laptop"]);
  assert.match(gmail.body, /### Everything/);
});

test("both shapes give the same original; anything else in the mailbox is ignored", async () => {
  const s = settings(workConfig());
  const a = await original(redirected(TICKETS[1]), s);
  const b = await original(forwarded(TICKETS[1]), s);
  const h = await original(forwarded(TICKETS[1], { html: true }), s);
  for (const o of [a, b, h]) {
    assert.equal(o.subject, "RE: [[TIC #3101]] Laptop won't power on");
    assert.equal(o.date, "2026-12-23T15:00:00.000Z");
    assert.deepEqual(o.to, [ME]);
    const e = parseTicketEmail(o, [s.me, s.myName]);
    assert.deepEqual([e.id, e.kind, e.toMe, e.note.text.split("\n")[0]], [3101, "updated", true, SECRET_NOTE]);
  }
  // A forward by someone else, a forward of someone else's email, other mail: not tickets.
  assert.equal(await original(forwarded({ ...TICKETS[1], outer: "stranger@example.org" }), s), null);
  assert.equal(await original(raw({ from: `${NAME} <${ME}>`, to: [BOX], subject: "FW: lunch?", at: TICKETS[1].at,
    text: "From: Friend <friend@example.org>\nSent: Wednesday, December 23, 2026 10:00 AM\nTo: me\nSubject: [[TIC #3101]] lunch?\n\nhi" }), s), null);
  assert.equal(await original(raw({ from: "Shop <deals@example.org>", to: [BOX], subject: "Sale", at: TICKETS[1].at, text: "50% off" }), s), null);
  // A 2 MB attachment, cut at 300 KB: the text part still reads.
  const big = await original(Buffer.from(redirected({ ...TICKETS[1], attach: 2_000_000 })).subarray(0, 300000), s);
  assert.equal(parseTicketEmail(big, ME).note.text.split("\n")[0], SECRET_NOTE);
});

test("not set up: connected false with what to do, not an error", async () => {
  const box = fakeBox([]);
  const r = await handleApp({ config: testConfig(), method: "GET", path: "/app/work", fetchFn: fakeWorld().fetchFn, work: { box } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { connected: false, problem: NOT_CONNECTED, mine: [], queue: [] });
  assert.equal(box.calls.length, 0);
});

test("the list: both shapes, duplicates once, new mail only on later reads, cached a minute, Spam reported", async () => {
  const config = workConfig();
  const w = fakeWorld();
  const box = fakeBox([redirected(TICKETS[0]), forwarded(TICKETS[1]), redirected(TICKETS[2]), redirected(TICKETS[2]), redirected(TICKETS[3]), forwarded(TICKETS[4])]);
  const get = (q = "") => handleApp({ config, method: "GET", path: "/app/work", query: new URLSearchParams(q), fetchFn: w.fetchFn, work: { box, now: NOW } });
  let r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.json.connected, true);
  assert.equal(r.json.replies, undefined, "no replies for now");
  assert.deepEqual(r.json.mine.map((t) => t.id), [3101, 3090]);
  assert.deepEqual(r.json.queue.map((t) => t.id), [3102], "the duplicate counts once");
  assert.deepEqual(Object.keys(r.json.mine[0]).sort(), ["done", "id", "mine", "note", "opened", "requester", "state", "title", "type", "updated"]);
  assert.deepEqual(box.calls, [{ validity: null, after: 0 }]);

  await get();
  assert.equal(box.calls.length, 1, "served from memory");
  box.add(redirected({ id: 3103, title: "Badge reader", at: "2026-12-23T17:00:00Z", event: "opened" }));
  r = await get("fresh=1");
  assert.deepEqual(box.calls[1], { validity: "1", after: 6 }, "only what's new");
  assert.deepEqual(r.json.queue.map((t) => t.id), [3103, 3102]);
  // A new uidValidity reads everything again.
  box.validity = "2";
  box.spam = 2;
  r = await get("fresh=1");
  assert.deepEqual(r.json.queue.map((t) => t.id), [3103, 3102]);
  assert.equal(r.json.problem, "2 helpdesk emails are in Spam");
  noTicketText(w.auditRows());
});

test("a failed read keeps the last list (stale); a refused password says what to do", async () => {
  const config = workConfig();
  const box = fakeBox(TICKETS.map(redirected));
  assert.equal((await appWork(config, { box, now: NOW })).mine.length, 2);
  box.read = async () => { throw new WorkError("Couldn't read the work mailbox"); };
  const r = await appWork(config, { fresh: true, box, now: NOW });
  assert.deepEqual([r.stale, r.problem, r.mine.length], [true, "Couldn't read the work mailbox", 2]);
  forget(config);
  box.read = async () => { throw new WorkError("The work mailbox refused the password. Run edith work connect again.", 401); };
  const off = await appWork(config, { box, now: NOW });
  assert.deepEqual([off.connected, off.problem], [false, "The work mailbox refused the password. Run edith work connect again."]);
  // Something unexpected never shows its own words.
  forget(config);
  box.read = async () => { throw new Error(SECRET_NOTE); };
  const w = fakeWorld();
  const x = await handleApp({ config, method: "GET", path: "/app/work", fetchFn: w.fetchFn, work: { box } });
  assert.equal(x.status, 502);
  noTicketText([x.json, w.auditRows()]);
});

test("check off and undo: ticket number and time on disk, number and outcome in the audit", async () => {
  const config = workConfig();
  const w = fakeWorld();
  const box = fakeBox(TICKETS.map(redirected));
  const post = (body) => handleApp({ config, method: "POST", path: "/app/work/check", body, fetchFn: w.fetchFn, work: { box } });
  let r = await post({ id: 3101 });
  assert.equal(r.status, 200);
  assert.ok(readStore(config).checked[3101]);
  assert.deepEqual((await appWork(config, { box })).mine.map((t) => t.id), [3090]);
  await post({ id: 3101, undo: true });
  assert.equal(readStore(config).checked[3101], undefined);
  r = await post({ id: "nope" });
  assert.equal(r.status, 400);
  assert.equal((await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: 3101, text: "hi" }, fetchFn: w.fetchFn })).status, 404, "no replies");
  const rows = w.auditRows().filter((x) => x.source === "work-app" && x.name.startsWith("work"));
  assert.deepEqual(rows.map((x) => [x.name, x.input, x.output, x.ok]),
    [["work check", '{"id":3101}', "ok", 1], ["work uncheck", '{"id":3101}', "ok", 1], ["work check", null, "failed", 0]]);
  await Promise.all([checkOff(config, { id: 1 }), checkOff(config, { id: 2 })]);
  assert.ok(readStore(config).checked[1] && readStore(config).checked[2], "two presses at once both land");
  const file = join(config.home, "work.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["checked"]);
  noTicketText(readFileSync(file, "utf8"));
});

test("what I did since a time: closes, state changes, check-offs and my signed notes; plain-text summary", async () => {
  const config = workConfig();
  const box = fakeBox(TICKETS.map(redirected));
  await checkOff(config, { id: 3090 }, { now: new Date("2026-12-23T17:00:00Z") });
  const out = await workSince(config, "2026-12-23T12:00:00Z", NOW, { box });
  assert.equal(out.since, "2026-12-23T12:00:00.000Z");
  assert.deepEqual(out.tickets.map((t) => [t.id, t.did, t.notes.length]), [
    [3085, ["closed"], 0],
    [3090, ["checked off"], 0],
    [3101, ["state changed"], 1],
  ]);
  assert.match(out.tickets[2].notes[0], /^Zebra/);
  assert.deepEqual((await workSince(config, "2026-12-23T17:30:00Z", NOW, { box })).tickets, []);
  await assert.rejects(workSince(config, "not a time", NOW, { box }), /Since when/);

  const s = ticketSummary(out.tickets, "since 7:00 AM");
  assert.equal(s.subject, "Tickets since 7:00 AM: 3 tickets");
  assert.match(s.text, /#3101 Laptop won't power on \(Sample Teacher\), now In Progress\n {2}Did: state changed\n {2}Your notes:\n {2}- Zebra/);
  assert.equal(ticketSummary([{ id: 1, title: "Reset", requester: null, state: "Closed", did: [], notes: ["New password: Hunter2"] }], "today").text.includes("Hunter2"), false);
  assert.equal(ticketSummary([], "today").subject, "Tickets today: nothing yet");

  assert.equal(nyMidnight("2026-12-23").toISOString(), "2026-12-23T05:00:00.000Z");
  assert.equal(nyMidnight("2026-07-04").toISOString(), "2026-07-04T04:00:00.000Z");
  assert.equal((await workDay(config, "2026-12-23", NOW, { box })).tickets.length, 3);
  const r = await handleApp({ config, method: "GET", path: "/app/work/day", query: new URLSearchParams("date=2026-12-2x"), fetchFn: fakeWorld().fetchFn, work: { box } });
  assert.equal(r.status, 400);
});

test("what I did: a note under the closing one counts once, out-of-office messages don't, a close under an auto-reply subject does", async () => {
  const config = workConfig();
  const mine = (gap) => `Swapped the fuser.${gap}\nThanks,\n${NAME}`;
  const history = (gap) => ["### Everything above this line is added to your ticket ###", `From: ${NAME}`, "User: Office Staff", "Hi,", "The state of ticket 3200 was set to Closed.",
    `From: [Internal] Helpdesk <${HELPDESK}>`, "Date: Wed, 23 Dec 2026 10:05:00 (UTC -05:00)", "Ticket closed", FOOTER,
    `From: Helpdesk <${HELPDESK}>`, "Date: Wed, 23 Dec 2026 10:00:00 (UTC -05:00)", mine(gap), FOOTER,
    `From: Helpdesk <${HELPDESK}>`, "Date: Wed, 23 Dec 2026 09:59:00 (UTC -05:00)", `Automated reply:\nI am away.\n${NAME}`, FOOTER,
    `From: Helpdesk <${HELPDESK}>`, "Date: Mon, 21 Dec 2026 10:00:00 (UTC -05:00)", `An older note.\n${NAME}`, FOOTER].join("\n");
  const mail = (n, subject, text) => raw({ from: HELPDESK, to: [ME], subject, at: `2026-12-23T15:0${n}:00Z`, text, messageId: `h${n}@example.org` });
  const box = fakeBox([mail(5, "RE: Automatic reply: [[TIC #3200]] Printer", history("")), mail(6, "RE: [[TIC #3200]] Printer", history("\n\u00a0\n[cid:x]"))]);
  const { tickets } = await workSince(config, "2026-12-23T05:00:00Z", new Date("2026-12-23T20:00:00Z"), { box });
  assert.equal(tickets.length, 1);
  assert.deepEqual(tickets[0].did, ["closed"]);
  assert.equal(tickets[0].notes.length, 1);
  assert.match(tickets[0].notes[0], /^Swapped the fuser\./);
});

test("email me: only ever to the @iu19.org summary address, by SMTP, audited as sent or failed only", async () => {
  const config = workConfig();
  const w = fakeWorld();
  const sent = [];
  const transport = async (s) => ({ sendMail: async (m) => { sent.push({ host: smtpHost(s.host), ...m }); }, close() {} });
  const out = await sendSelf(config, { subject: "Tickets today: 1 ticket", text: `#3101 ${SECRET_NOTE}`, to: "someone@else.example" }, { transport, fetchFn: w.fetchFn });
  assert.deepEqual(out, { ok: true, to: SUMMARY_TO });
  assert.deepEqual(sent.map((m) => [m.host, m.from, m.to, m.cc, m.bcc]), [["smtp.example.org", BOX, SUMMARY_TO, undefined, undefined]]);
  await assert.rejects(sendSelf(config, { subject: "", text: "x" }, { transport, fetchFn: w.fetchFn }), /subject/);
  await assert.rejects(sendSelf(config, { subject: "s", text: "x".repeat(20001) }, { transport, fetchFn: w.fetchFn }), /text/);
  await assert.rejects(sendSelf(workConfig({ summaryTo: "pat@example.org" }), { subject: "s", text: "x" }, { transport, fetchFn: w.fetchFn }), /@iu19\.org/);
  const slow = async () => ({ sendMail: async () => { const e = new Error(SECRET_NOTE); e.code = "ETIMEDOUT"; throw e; } });
  await assert.rejects(sendSelf(config, { subject: "s", text: "x" }, { transport: slow, fetchFn: w.fetchFn }), /may have been sent/);
  assert.equal(sent.length, 1);
  const rows = w.auditRows().filter((x) => x.name === "work email me");
  assert.deepEqual(rows.map((x) => [x.input, x.output]), [[null, "sent"], [null, "failed"], [null, "failed"], [null, "failed"], [null, "failed"]]);
  noTicketText(w.auditRows());
});

test("words about tickets are always heard by the Mac's own Whisper, even if /app/listen gets a cloud transcriber", async () => {
  const config = testConfig();
  const w = fakeWorld();
  const cloud = async () => { throw new Error("a cloud transcriber must not hear this"); };
  const local = async () => "back after lunch";
  let r = await handleApp({ config, method: "POST", path: "/app/listen", body: { audio: "AAAA", local: true }, fetchFn: w.fetchFn, listen: cloud, listenLocal: local });
  assert.deepEqual([r.status, r.json.heard], [200, "back after lunch"]);
  r = await handleApp({ config, method: "POST", path: "/app/listen", body: { audio: "AAAA" }, fetchFn: w.fetchFn, listen: async () => "cloud", listenLocal: local });
  assert.equal(r.json.heard, "cloud");
});

test("the work mailbox and edith mail's accounts never mix", async () => {
  const config = workConfig();
  await assert.rejects(addAccount(config, BOX, { host: "imap.example.org", password: "x", look: async () => ({}) }), /work tickets mailbox/);
  const shared = testConfig({ mail: { accounts: [{ user: "shared@example.org", host: "imap.example.org", password: "p" }] } });
  await assert.rejects(connect(shared, { address: "shared@example.org", host: "imap.example.org", password: "app pass" }, { box: fakeBox([]) }), /edith mail's accounts/);
});

test("edith work: Terminal only, connect tries the login and saves 0600, nothing it prints is audited", async () => {
  const config = testConfig({ work: { me: ME, myName: NAME, helpdesk: HELPDESK, summaryTo: SUMMARY_TO } });
  forget(config);
  const w = fakeWorld();
  const box = fakeBox(TICKETS.map(redirected));
  const cli = async (opts, ...argv) => {
    const lines = [];
    const code = await run(argv, { config, fetchFn: w.fetchFn, out: (s) => lines.push(s), tty: true, env: {}, askPassword: async () => "app pass", workDeps: { box }, ...opts });
    return { code, text: lines.join("\n") };
  };
  let r = await cli({ tty: false }, "work", "today");
  assert.deepEqual([r.code, /only runs when typed in Terminal/.test(r.text)], [1, true]);
  r = await cli({ env: { EDITH_REQUEST_ID: "abc123" } }, "work", "status");
  assert.equal(r.code, 1);
  assert.equal(box.calls.length, 0, "OpenClaw got nothing");

  r = await cli({ askPassword: async () => "wrong" }, "work", "connect", BOX, "--host", "imap.example.org");
  assert.deepEqual([r.code, r.text], [1, "Error: The work mailbox refused the password. Run edith work connect again."]);
  r = await cli({}, "work", "connect", BOX, "--host", "imap.example.org");
  assert.equal(r.code, 0, r.text);
  const saved = JSON.parse(readFileSync(config.path, "utf8")).work;
  assert.deepEqual([saved.address, saved.host, saved.password], [BOX, "imap.example.org", "app pass"]);
  assert.equal(statSync(config.path).mode & 0o777, 0o600);

  r = await cli({}, "work", "status");
  assert.equal(r.code, 0);
  assert.match(r.text, /^Reading tickets-box@example\.org \(imap\.example\.org\), read-only\. \d+ mine open/);
  noTicketText(r.text);
  r = await cli({}, "work", "today");
  assert.equal(r.code, 0);
  r = await cli({}, "work", "disconnect");
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(readFileSync(config.path, "utf8")).work.password, undefined);
  assert.equal(await status(config, { box }), NOT_CONNECTED);
  const rows = w.auditRows().filter((x) => x.name?.startsWith("work"));
  assert.deepEqual(rows.map((x) => [x.name, x.input, x.output, x.ok]), [
    ["work today", null, null, 0], ["work status", null, null, 0], ["work connect", null, null, 0], ["work connect", null, null, 1],
    ["work status", null, null, 1], ["work today", null, null, 1], ["work disconnect", null, null, 1],
  ]);
  noTicketText(w.auditRows());
});

test("disconnect forgets the password but keeps the check-offs", async () => {
  const config = workConfig();
  writeFileSync(config.path, JSON.stringify({ work: { address: BOX, host: "imap.example.org", password: "app pass" } }));
  await checkOff(config, { id: 7 });
  disconnect(config);
  assert.ok(readStore(config).checked[7]);
  assert.equal(settings(config), null);
});
