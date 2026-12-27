// Work Tickets on the Mac, against a fake Microsoft. Every ticket, name and
// address here is made up: this repo may be public.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTodo, openTodo, parseTicketEmail } from "../src/work-tickets.mjs";
import {
  accessToken, appWork, checkOff, connect, disconnect, escapeHtml, EXPIRED, forget, NOT_CONNECTED, nyMidnight,
  readStore, reply, sendSelf, status, ticketSummary, workDay, workSince,
} from "../src/work.mjs";
import { handleApp } from "../src/app-api.mjs";
import { run } from "../bin/edith.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const ME = "pat.tech@example.org";
const NAME = "Pat Tech";
const HELPDESK = "helpdesk@example.org";
const TEAM = [ME, "agent1@example.org", "agent2@example.org", "agent3@example.org"];
const FOOTER = "[newlogo.jpg]\n[Lansweeper.png]\nHelpdesk Solution\nPowered By Lansweeper";
const SECRET_NOTE = "Zebra-violet-42 is the made-up secret ticket text";

// One helpdesk email in Lansweeper's format, as Graph returns it.
function graphMail({ id, title, at, event, requester = "Sample Teacher", actor = requester, note = "It won't turn on.", noteBy = requester,
  noteEmail = "teacher@example.org", team = false, from = HELPDESK, msg }) {
  const line = event === "opened"
    ? `${actor} opened ticket ${id} under the type IT Support.\nWe would like to notify you and the other agents of your team that this ticket is currently unassigned.`
    : event === "Closed" ? `The state of ticket ${id} was set to Closed.`
      : `${actor} updated ticket ${id}. The state is currently set to ${event}.`;
  const text = ["### Everything above this line is added to your ticket ###", `From: ${actor}`, `User: ${requester}`, "Hi,", line,
    "To respond, answer to this email or log in to the helpdesk.", `From: ${noteBy} <${noteEmail}>`, "Date: Wed, 23 Dec 2026 08:38:54 (UTC -05:00)",
    note, FOOTER].join("\n");
  const to = team || event === "opened" ? TEAM : [ME];
  return {
    id: msg || `msg-${id}-${at}`, subject: `${event === "opened" ? "" : "RE: "}[[TIC #${id}]] ${title}`,
    from: { emailAddress: { address: from } },
    toRecipients: to.map((address) => ({ emailAddress: { address } })), ccRecipients: [],
    receivedDateTime: at, body: { contentType: "text", content: text },
  };
}

const MAILS = [
  graphMail({ id: 3101, title: "Laptop won't power on", at: "2026-12-23T14:00:00Z", event: "opened" }),
  graphMail({ id: 3101, title: "Laptop won't power on", at: "2026-12-23T15:00:00Z", event: "In Progress", actor: NAME, note: SECRET_NOTE, noteBy: NAME, noteEmail: ME }),
  graphMail({ id: 3102, title: "Room 12 projector", at: "2026-12-23T16:00:00Z", event: "opened", requester: "Test Person" }),
  graphMail({ id: 3090, title: "Printer offline", at: "2026-12-22T15:00:00Z", event: "In Progress", requester: "Office Staff" }),
  graphMail({ id: 3085, title: "Voicemail reset", at: "2026-12-23T13:00:00Z", event: "Closed", requester: "Another User", actor: NAME }),
  { ...graphMail({ id: 3999, title: "Not from the helpdesk", at: "2026-12-23T13:00:00Z", event: "opened", from: "someone@example.org" }) },
];

/** A fake Microsoft: sign-in, Graph's mailbox (in two pages), reply and sendMail. */
function fakeMicrosoft({ mails = MAILS, refreshError = null, rotate = true, slowSend = false } = {}) {
  const w = fakeWorld();
  const seen = { token: [], graph: [], replies: [], sent: [] };
  let n = 0;
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  const outer = w.fetchFn;
  w.fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://login.microsoftonline.com/")) {
      const f = Object.fromEntries(new URLSearchParams(init.body));
      seen.token.push({ url: u, ...f });
      if (refreshError && f.grant_type === "refresh_token") return json(400, { error: refreshError, error_description: `AADSTS: ${SECRET_NOTE}` });
      n++;
      return json(200, { access_token: `at-${n}`, expires_in: 3600, ...(rotate || f.grant_type !== "refresh_token" ? { refresh_token: `rt-${n}` } : {}) });
    }
    if (u.startsWith("https://graph.microsoft.com/")) {
      seen.graph.push({ url: u, method: init.method || "GET", auth: init.headers?.Authorization, body: init.body });
      if (u.includes("/me?")) return json(200, { displayName: NAME, mail: ME });
      if (u.includes("/reply")) {
        if (slowSend) { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
        seen.replies.push({ url: u, body: JSON.parse(init.body) });
        return new Response(null, { status: 202 });
      }
      if (u.endsWith("/me/sendMail")) { seen.sent.push(JSON.parse(init.body)); return new Response(null, { status: 202 }); }
      if (u.includes("/me/messages")) {
        const page = u.includes("skip=2") ? 1 : 0;
        const value = page ? mails.slice(2) : mails.slice(0, 2);
        return json(200, { value, ...(page ? {} : { "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=2" }) });
      }
      return json(404, { error: { code: "NotFound", message: SECRET_NOTE } });
    }
    return outer(url, init);
  };
  return { ...w, seen };
}

function workConfig(overrides = {}) {
  const config = testConfig({ work: { clientId: "client-abc", tenantId: "tenant-xyz", helpdesk: HELPDESK, replies: true, days: 30, ...overrides } });
  return config;
}

function signedIn(config) {
  writeFileSync(join(config.home, "work.json"), JSON.stringify({ refreshToken: "rt-0", checked: {}, replied: {} }), { mode: 0o600 });
  return config;
}

const NOW = new Date("2026-12-23T18:00:00Z");
const noTicketText = (s) => {
  const t = JSON.stringify(s);
  for (const bad of [SECRET_NOTE, "Laptop", "projector", "Sample Teacher", "Printer"]) assert.ok(!t.includes(bad), `found "${bad}" in ${t.slice(0, 300)}`);
};

beforeEach(() => {});

test("the ported parser and list match the glasses app's", () => {
  const mails = MAILS.filter((m) => m.from.emailAddress.address === HELPDESK).map((m) => ({ messageId: m.id, subject: m.subject, from: HELPDESK, to: m.toRecipients.map((r) => r.emailAddress.address), cc: [],
    date: m.receivedDateTime, text: m.body.content }));
  const events = mails.map((m) => parseTicketEmail(m, ME)).filter(Boolean);
  assert.equal(events.length, 5);
  const t = buildTodo(events, {});
  const { mine, queue } = openTodo(t, NOW);
  assert.deepEqual(mine.map((x) => x.id), [3101, 3090]);
  assert.deepEqual(queue.map((x) => x.id), [3102]);
  assert.equal(mine[0].note.text, SECRET_NOTE);
  assert.equal(mine[0].replyTo, "msg-3101-2026-12-23T15:00:00Z");
  assert.equal(parseTicketEmail({ ...mails[0], subject: "Automatic reply: [[TIC #3101]] x" }, ME), null);
  const back = parseTicketEmail({ ...mails[0], text: mails[0].text.replace(/Sample Teacher opened ticket 3101 under the type IT Support\./, "The state of ticket 3101 was set to In Progress.") }, ME);
  assert.deepEqual([back.kind, back.state], ["updated", "In Progress"]);
  // Checked off after the newest email: off the list; a later email puts it back.
  assert.equal(openTodo(buildTodo(events, { 3101: "2026-12-23T16:00:00Z" }), NOW).mine.length, 1);
  assert.equal(openTodo(buildTodo(events, { 3101: "2026-12-23T14:30:00Z" }), NOW).mine.length, 2);
});

test("not set up, or not signed in: connected false with what to do, not an error", async () => {
  const w = fakeMicrosoft();
  let r = await handleApp({ config: testConfig(), method: "GET", path: "/app/work", fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { connected: false, replies: false, problem: NOT_CONNECTED, mine: [], queue: [] });
  r = await handleApp({ config: workConfig(), method: "GET", path: "/app/work", fetchFn: w.fetchFn });
  assert.equal(r.json.connected, false);
  assert.equal(r.json.problem, NOT_CONNECTED);
  assert.equal(w.seen.graph.length + w.seen.token.length, 0);
  // Never the multi-tenant endpoint.
  r = await handleApp({ config: signedIn(workConfig({ tenantId: "common" })), method: "GET", path: "/app/work", fetchFn: w.fetchFn });
  assert.equal(r.json.connected, false);
  assert.match(r.json.problem, /not common/);
});

test("the list: only the helpdesk's mail, both pages, cached for a minute, fresh on request", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const r = await handleApp({ config, method: "GET", path: "/app/work", fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.equal(r.json.connected, true);
  assert.equal(r.json.replies, true);
  assert.deepEqual(r.json.mine.map((t) => t.id), [3101, 3090]);
  assert.ok(!JSON.stringify(r.json).includes("3999"), "mail from anyone else is dropped");
  const list = w.seen.graph.filter((g) => g.url.includes("/me/messages"));
  assert.equal(list.length, 2, "followed the next page");
  const filter = new URL(list[0].url).searchParams.get("$filter");
  assert.match(filter, /^from\/emailAddress\/address eq 'helpdesk@example\.org' and receivedDateTime ge /);
  assert.ok(w.seen.graph.every((g) => g.url.startsWith("https://graph.microsoft.com/v1.0/me")), "only the signed-in mailbox");
  assert.equal(w.seen.token.length, 1);
  assert.equal(w.seen.token[0].scope, "offline_access User.Read Mail.Read Mail.Send");
  assert.match(w.seen.token[0].url, /\/tenant-xyz\/oauth2\/v2\.0\/token$/);
  // The rotated refresh token is kept, mode 0600.
  assert.equal(readStore(config).refreshToken, "rt-1");
  assert.equal(statSync(join(config.home, "work.json")).mode & 0o777, 0o600);
  // On disk: the token and ticket numbers only.
  noTicketText(readFileSync(join(config.home, "work.json"), "utf8"));

  await handleApp({ config, method: "GET", path: "/app/work", fetchFn: w.fetchFn });
  assert.equal(w.seen.graph.filter((g) => g.url.includes("/me/messages")).length, 2, "served from memory");
  await handleApp({ config, method: "GET", path: "/app/work", query: new URLSearchParams("fresh=1"), fetchFn: w.fetchFn });
  assert.equal(w.seen.graph.filter((g) => g.url.includes("/me/messages")).length, 4, "fresh=1 reads again");
  assert.equal(w.seen.token.length, 1, "the access token is reused");
  // Nothing about tickets in the audit log from reading the list.
  noTicketText(w.auditRows());
});

test("a next page that points anywhere but Graph is not followed", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const inner = w.fetchFn;
  const urls = [];
  w.fetchFn = async (url, init) => {
    urls.push(String(url));
    if (String(url).includes("/me/messages")) {
      return new Response(JSON.stringify({ value: MAILS.slice(0, 2), "@odata.nextLink": "https://evil.example/steal" }), { status: 200 });
    }
    return inner(url, init);
  };
  const r = await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  assert.equal(r.connected, true);
  assert.ok(!urls.some((u) => u.includes("evil")));
});

test("refreshes share one call; an expired sign-in says what to do; a failed read keeps the last list", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const [a, b] = await Promise.all([accessToken(config, w.fetchFn), accessToken(config, w.fetchFn)]);
  assert.equal(a, b);
  assert.equal(w.seen.token.length, 1);

  const ok = await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  assert.equal(ok.mine.length, 2);
  // Now the sign-in has expired and the token in memory is gone.
  forget(config);
  const bad = fakeMicrosoft({ refreshError: "invalid_grant" });
  let r = await appWork(config, { fresh: true, fetchFn: bad.fetchFn, now: NOW });
  assert.deepEqual([r.connected, r.problem], [false, EXPIRED]);
  noTicketText(r.problem);

  // With a list in memory, a failure serves it as stale.
  forget(config);
  await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  const failing = async (url, init) => (String(url).includes("/me/messages")
    ? new Response(JSON.stringify({ error: { code: "ErrorServerBusy", message: SECRET_NOTE } }), { status: 503 }) : w.fetchFn(url, init));
  r = await appWork(config, { fresh: true, fetchFn: failing, now: NOW });
  assert.equal(r.stale, true);
  assert.equal(r.problem, "Outlook said 503 (ErrorServerBusy)");
  assert.equal(r.mine.length, 2);
});

test("check off and undo: ticket number and time on disk, number and outcome in the audit", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  let r = await handleApp({ config, method: "POST", path: "/app/work/check", body: { id: 3101 }, fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.ok(readStore(config).checked[3101]);
  const list = await appWork(config, { fetchFn: w.fetchFn });
  assert.deepEqual(list.mine.map((t) => t.id), [3090]);
  r = await handleApp({ config, method: "POST", path: "/app/work/check", body: { id: 3101, undo: true }, fetchFn: w.fetchFn });
  assert.equal(readStore(config).checked[3101], undefined);
  r = await handleApp({ config, method: "POST", path: "/app/work/check", body: { id: "nope" }, fetchFn: w.fetchFn });
  assert.equal(r.status, 400);
  const rows = w.auditRows().filter((x) => x.source === "work-app");
  assert.deepEqual(rows.map((x) => [x.name, x.input, x.output, x.ok]),
    [["work check", '{"id":3101}', "ok", 1], ["work uncheck", '{"id":3101}', "ok", 1], ["work check", null, "failed", 0]]);
  // Two presses at once both land.
  await Promise.all([checkOff(config, { id: 1 }), checkOff(config, { id: 2 })]);
  assert.ok(readStore(config).checked[1] && readStore(config).checked[2]);
});

test("reply: only on that ticket's email, 1 to 2000 characters, never in the audit, never retried", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const list = await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  const t = list.mine[0];
  const words = `I'll swap it after lunch. ${SECRET_NOTE}`;
  let r = await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: t.id, messageId: t.replyTo, text: words }, fetchFn: w.fetchFn });
  assert.equal(r.status, 200);
  assert.equal(w.seen.replies.length, 1);
  assert.deepEqual(w.seen.replies[0].body, { comment: words });
  assert.match(w.seen.replies[0].url, /\/me\/messages\/msg-3101-2026-12-23T15%3A00%3A00Z\/reply$/);
  assert.ok(readStore(config).replied[3101]);

  // Someone else's email, too long, empty: refused, nothing sent.
  r = await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: 3090, messageId: t.replyTo, text: words }, fetchFn: w.fetchFn });
  assert.equal(r.status, 409);
  r = await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: t.id, messageId: t.replyTo, text: "x".repeat(2001) }, fetchFn: w.fetchFn });
  assert.equal(r.status, 400);
  r = await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: t.id, messageId: t.replyTo, text: "  " }, fetchFn: w.fetchFn });
  assert.equal(r.status, 400);
  assert.equal(w.seen.replies.length, 1);

  // A send that times out is not retried and says it may have gone.
  const slow = fakeMicrosoft({ slowSend: true });
  r = await handleApp({ config, method: "POST", path: "/app/work/reply", body: { id: t.id, messageId: t.replyTo, text: words }, fetchFn: slow.fetchFn });
  assert.equal(r.status, 504);
  assert.match(r.json.error, /may have been sent, check the ticket/);
  assert.equal(slow.seen.graph.filter((g) => g.url.includes("/reply")).length, 1, "tried once, not again");

  // Replies off: 403, and Mail.Send isn't asked for.
  const off = signedIn(workConfig({ replies: false }));
  forget(off);
  const w2 = fakeMicrosoft();
  const l2 = await appWork(off, { fetchFn: w2.fetchFn, now: NOW });
  assert.equal(l2.replies, false);
  assert.equal(w2.seen.token[0].scope, "offline_access User.Read Mail.Read");
  r = await handleApp({ config: off, method: "POST", path: "/app/work/reply", body: { id: t.id, messageId: t.replyTo, text: "ok" }, fetchFn: w2.fetchFn });
  assert.equal(r.status, 403);

  // None of the words reached the audit log, in success or failure.
  noTicketText([...w.auditRows(), ...slow.auditRows(), ...w2.auditRows()]);
  assert.ok(w.auditRows().some((x) => x.name === "work reply" && x.output === "sent" && x.input === '{"id":3101}'));
});

test("an error deep inside never carries ticket text to the audit or the answer", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const weird = async (url, init) => (String(url).includes("/me/messages")
    ? new Response(`not json ${SECRET_NOTE}`, { status: 500 }) : w.fetchFn(url, init));
  const r = await handleApp({ config, method: "GET", path: "/app/work", fetchFn: weird });
  noTicketText(r.json);
  noTicketText(w.auditRows());
});

test("what I did since a time: my check-offs, replies, updates, closes and notes; plain-text summary", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  await appWork(config, { fetchFn: w.fetchFn, now: NOW });
  await checkOff(config, { id: 3090 }, { now: new Date("2026-12-23T17:00:00Z") });
  const out = await workSince(config, "2026-12-23T12:00:00Z", NOW, { fetchFn: w.fetchFn });
  assert.equal(out.since, "2026-12-23T12:00:00.000Z");
  assert.deepEqual(out.tickets.map((t) => [t.id, t.did, t.notes]), [
    [3085, ["closed"], []],
    [3090, ["checked off"], []],
    [3101, ["updated"], [SECRET_NOTE]],
  ]);
  // Since later: nothing.
  assert.deepEqual((await workSince(config, "2026-12-23T17:30:00Z", NOW, { fetchFn: w.fetchFn })).tickets, []);

  const s = ticketSummary(out.tickets, "since 7:00 AM");
  assert.equal(s.subject, "Tickets since 7:00 AM: 3 tickets");
  assert.match(s.text, /#3101 Laptop won't power on \(Sample Teacher\), now In Progress\n {2}Did: updated\n {2}Your notes:\n {2}- Zebra/);
  assert.equal(ticketSummary([], "today").subject, "Tickets today: nothing yet");

  // A New York day, through the app API.
  assert.equal(nyMidnight("2026-12-23").toISOString(), "2026-12-23T05:00:00.000Z");
  assert.equal(nyMidnight("2026-07-04").toISOString(), "2026-07-04T04:00:00.000Z");
  const day = await workDay(config, "2026-12-23", NOW, { fetchFn: w.fetchFn });
  assert.equal(day.tickets.length, 3);
  const r = await handleApp({ config, method: "GET", path: "/app/work/day", query: new URLSearchParams("date=2026-12-2x"), fetchFn: w.fetchFn });
  assert.equal(r.status, 400);
});

test("email me: only ever to my own address, plain text, audited as sent or failed only", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const out = await sendSelf(config, { subject: "Tickets today: 1 ticket", text: `#3101 ${SECRET_NOTE}`, to: "someone@else.example" }, { fetchFn: w.fetchFn });
  assert.deepEqual(out, { ok: true, to: ME });
  assert.equal(w.seen.sent.length, 1);
  const m = w.seen.sent[0].message;
  assert.deepEqual(m.toRecipients, [{ emailAddress: { address: ME } }]);
  assert.equal(m.ccRecipients, undefined);
  assert.equal(m.body.contentType, "Text");
  await assert.rejects(sendSelf(config, { subject: "", text: "x" }, { fetchFn: w.fetchFn }), /subject/);
  await assert.rejects(sendSelf(config, { subject: "s", text: "x".repeat(20001) }, { fetchFn: w.fetchFn }), /text/);
  const off = signedIn(workConfig({ replies: false }));
  await assert.rejects(sendSelf(off, { subject: "s", text: "x" }, { fetchFn: w.fetchFn }), /turned off/);
  const rows = w.auditRows().filter((x) => x.name === "work email me");
  assert.deepEqual(rows.map((x) => [x.input, x.output]), [[null, "sent"], [null, "failed"], [null, "failed"], [null, "failed"]]);
  noTicketText(w.auditRows());
});

test("work replies are always heard by the Mac's own Whisper, even if /app/listen gets a cloud transcriber", async () => {
  // IU19 was promised spoken ticket replies never leave the Mac. `listen`
  // stands for whatever /app/listen uses for EDITH; `listenLocal` is Whisper.
  const config = testConfig();
  const w = fakeWorld();
  const cloud = async () => { throw new Error("a cloud transcriber must not hear a ticket reply"); };
  const local = async () => "back after lunch";
  let r = await handleApp({ config, method: "POST", path: "/app/listen", body: { audio: "AAAA", local: true }, fetchFn: w.fetchFn, listen: cloud, listenLocal: local });
  assert.deepEqual([r.status, r.json.heard], [200, "back after lunch"]);
  r = await handleApp({ config, method: "POST", path: "/app/listen", body: { audio: "AAAA" }, fetchFn: w.fetchFn, listen: async () => "cloud", listenLocal: local });
  assert.equal(r.json.heard, "cloud");
});

test("sign-in: PKCE and state in the browser link, one valid callback, HTML escaped, token kept", async () => {
  const config = workConfig();
  forget(config);
  const w = fakeMicrosoft();
  let link;
  const open = async (url) => {
    link = new URL(url);
    const redirect = link.searchParams.get("redirect_uri");
    // A stray request and a wrong state are turned away; the right one finishes.
    assert.equal((await fetch(`${redirect}/favicon.ico`)).status, 404);
    assert.equal((await fetch(`${redirect}/?code=x&state=wrong`)).status, 400);
    const good = await fetch(`${redirect.replace("localhost", "127.0.0.1")}/?code=the-code&state=${link.searchParams.get("state")}`);
    assert.equal(good.status, 200);
    assert.match(await good.text(), /Signed in as Pat Tech/);
  };
  const me = await connect(config, { fetchFn: w.fetchFn, open });
  assert.deepEqual(me, { name: NAME, mail: ME });
  assert.equal(link.origin + link.pathname, "https://login.microsoftonline.com/tenant-xyz/oauth2/v2.0/authorize");
  assert.equal(link.searchParams.get("code_challenge_method"), "S256");
  assert.match(link.searchParams.get("redirect_uri"), /^http:\/\/localhost:\d+$/);
  const ex = w.seen.token[0];
  assert.equal(ex.grant_type, "authorization_code");
  assert.equal(ex.code, "the-code");
  assert.equal(ex.client_secret, undefined);
  const { createHash } = await import("node:crypto");
  const challenge = createHash("sha256").update(ex.code_verifier).digest("base64url");
  assert.equal(link.searchParams.get("code_challenge"), challenge);
  assert.equal(readStore(config).refreshToken, "rt-1");
  assert.equal(escapeHtml(`<b>"x"&'`), "&lt;b&gt;&quot;x&quot;&amp;&#39;");

  // No answer in time: it gives up.
  await assert.rejects(connect(config, { fetchFn: w.fetchFn, open: async () => {}, timeoutMs: 50 }), /timed out/);
  // Disconnect forgets the token, keeps the ticket numbers.
  await checkOff(config, { id: 7 });
  await disconnect(config);
  assert.equal(readStore(config).refreshToken, "");
  assert.ok(readStore(config).checked[7]);
  assert.equal(await status(config, { fetchFn: w.fetchFn }), NOT_CONNECTED);
});

test("edith work only runs for a person at the Mac, and its output never reaches the audit", async () => {
  const config = signedIn(workConfig());
  forget(config);
  const w = fakeMicrosoft();
  const cli = async (opts, ...argv) => {
    const lines = [];
    const code = await run(argv, { config, fetchFn: w.fetchFn, out: (s) => lines.push(s), tty: true, env: {}, ...opts });
    return { code, text: lines.join("\n") };
  };
  let r = await cli({ tty: false }, "work", "today");
  assert.equal(r.code, 1);
  assert.match(r.text, /only runs when typed in Terminal/);
  r = await cli({ env: { EDITH_REQUEST_ID: "abc123" } }, "work", "status");
  assert.equal(r.code, 1);
  assert.equal(w.seen.graph.length, 0, "OpenClaw got nothing");

  r = await cli({}, "work", "status");
  assert.equal(r.code, 0);
  assert.match(r.text, /^Signed in as Pat Tech <pat\.tech@example\.org>\. Replies on\./);
  r = await cli({}, "work", "today");
  assert.equal(r.code, 0);
  r = await cli({}, "work", "connect", "only-one");
  assert.equal(r.code, 1);
  r = await cli({}, "work", "disconnect");
  assert.equal(r.code, 0);
  const rows = w.auditRows().filter((x) => x.name?.startsWith("work"));
  assert.deepEqual(rows.map((x) => [x.name, x.input, x.output, x.ok]), [
    ["work today", null, null, 0], ["work status", null, null, 0], ["work status", null, null, 1],
    ["work today", null, null, 1], ["work connect", null, null, 0], ["work disconnect", null, null, 1],
  ]);
  noTicketText(w.auditRows());
});

test("edith work connect saves the Entra IDs in config.json, mode 0600", async () => {
  const config = testConfig();
  forget(config);
  const w = fakeMicrosoft();
  const lines = [];
  const open = async (url) => {
    const link = new URL(url);
    await fetch(`${link.searchParams.get("redirect_uri")}/?code=c&state=${link.searchParams.get("state")}`);
  };
  const code = await run(["work", "connect", "client-new", "tenant-new"], { config, fetchFn: w.fetchFn, out: (s) => lines.push(s), tty: true, env: {}, workDeps: { open } });
  assert.equal(code, 0, lines.join("\n"));
  assert.match(lines.at(-1), /Connected: Pat Tech <pat\.tech@example\.org>'s mailbox\./);
  const saved = JSON.parse(readFileSync(config.path, "utf8"));
  assert.deepEqual([saved.work.clientId, saved.work.tenantId], ["client-new", "tenant-new"]);
  assert.equal(statSync(config.path).mode & 0o777, 0o600);
  assert.match(w.seen.token[0].url, /\/tenant-new\//);
});
