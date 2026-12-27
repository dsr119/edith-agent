// Work Tickets: Doug's IU19 helpdesk tickets, read from his own work mailbox
// through Microsoft Graph, here on the Mac. The glasses app (ProShopAppV1C g2,
// src/work/) shows them; the location reminders email Doug what he did.
//
// These rules were promised to IU19. Don't relax them:
//   - Only the signed-in user's own mailbox (/me), only mail from the helpdesk address.
//   - Ticket text (titles, requesters, notes, replies) never goes to an AI model,
//     OpenClaw, ntfy, Supabase or the D1 audit log, and is never written to disk
//     or to bridge.log. It lives in this process's memory only. Audit entries
//     carry the ticket number and the outcome, nothing else. Errors made here
//     never quote Microsoft's text back (WorkError, below).
//   - On disk (~/.edith/work.json, mode 0600, written atomically): the Microsoft
//     refresh token, checked-off ticket numbers with times, replied ticket
//     numbers with times. Nothing else.
//   - A reply is sent only from a confirmed press in the glasses app. Nothing
//     here retries a send.
//   - The summary email goes only from the signed-in address to itself.
//
// Sign-in is in a browser on the Mac (`edith work connect`): authorization code
// with PKCE, a public client (no secret), the IU19 tenant only.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audit } from "./audit.mjs";
import { buildTodo, openTodo, parseTicketEmail } from "./work-tickets.mjs";

const GRAPH = "https://graph.microsoft.com/v1.0";
const GRAPH_ORIGIN = "https://graph.microsoft.com/";
const BODY_MAX = 6000;           // the event line and newest note are near the top
const MAX_PAGES = 8;
const CACHE_MS = 60_000;
const EARLY_MS = 5 * 60_000;     // refresh the access token this long before it runs out
const SIGN_IN_MS = 5 * 60_000;
const CALL_MS = 20_000;
const SEND_MS = 30_000;
const KEEP = 500;                // ticket numbers kept in each log
export const REPLY_MAX = 2000;
export const SUBJECT_MAX = 200;
export const TEXT_MAX = 20000;
export const NOT_CONNECTED = "Not connected yet: run edith work connect on the Mac";
export const EXPIRED = "Work sign-in expired. Run edith work connect on the Mac.";

/**
 * Every error this file makes. Its message is written here, never copied from
 * Microsoft or from an email, so it is safe to show and to audit.
 */
export class WorkError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; this.work = true; }
}

/** What may go into the audit log for an error: our own words, or nothing specific. */
export const safeError = (err) => (err?.work ? err.message : "unexpected error");

// ---------------------------------------------------------------------------
// Settings and the small file on disk
// ---------------------------------------------------------------------------

const work = (config) => ({ clientId: "", tenantId: "", helpdesk: "helpdesk@iu19.org", replies: true, days: 30, ...(config.work || {}) });
const TENANT = /^[a-z0-9][a-z0-9.-]*$/i;
const BROAD = ["common", "organizations", "consumers"];

function settings(config) {
  const w = work(config);
  const tenant = String(w.tenantId || "").trim();
  const clientId = String(w.clientId || "").trim();
  if (!clientId || !tenant) return null;
  // One organization's accounts only: never the multi-tenant endpoints.
  if (BROAD.includes(tenant.toLowerCase()) || !TENANT.test(tenant)) throw new WorkError("work.tenantId must be IU19's tenant (its ID or domain), not common or organizations", 400);
  const helpdesk = String(w.helpdesk || "").trim().toLowerCase();
  if (!/^[^\s'@<>]+@[^\s'@<>]+\.[a-z]{2,}$/i.test(helpdesk)) throw new WorkError("work.helpdesk must be one email address", 400);
  const days = Math.min(Math.max(Math.round(Number(w.days) || 30), 1), 90);
  return { clientId, tenant, helpdesk, replies: w.replies !== false, days };
}

const scopes = (s) => ["offline_access", "User.Read", "Mail.Read", ...(s.replies ? ["Mail.Send"] : [])].join(" ");
const authority = (s) => `https://login.microsoftonline.com/${encodeURIComponent(s.tenant)}/oauth2/v2.0`;

const storeFile = (config) => join(config.home, "work.json");

export function readStore(config) {
  try {
    const raw = JSON.parse(readFileSync(storeFile(config), "utf8"));
    return { refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : "", checked: raw.checked || {}, replied: raw.replied || {} };
  } catch {
    return { refreshToken: "", checked: {}, replied: {} };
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
    const cur = readStore(config);
    const val = change(cur) || cur;
    const clean = { refreshToken: String(val.refreshToken || ""), checked: newest(val.checked || {}), replied: newest(val.replied || {}) };
    mkdirSync(config.home, { recursive: true });
    const tmp = `${storeFile(config)}.${process.pid}.new`;
    writeFileSync(tmp, JSON.stringify(clean), { mode: 0o600 });
    renameSync(tmp, storeFile(config));
    return clean;
  });
  writing = next.catch(() => {});
  return next;
}

/** Saves the Entra app's IDs in config.json, the same way `edith mail add` saves accounts. */
export function saveIds(config, clientId, tenantId) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(config.path, "utf8")); } catch (err) { if (err.code !== "ENOENT") throw err; }
  raw.work = { ...(raw.work || {}), clientId: String(clientId).trim(), tenantId: String(tenantId).trim() };
  mkdirSync(config.home, { recursive: true });
  const tmp = `${config.path}.new`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, config.path);
  config.work = { ...work(config), ...raw.work };
}

// ---------------------------------------------------------------------------
// Memory: the access token, who's signed in, and the last list of emails
// ---------------------------------------------------------------------------

const memory = new Map();
const mem = (config) => {
  if (!memory.has(config.home)) memory.set(config.home, { token: null, expires: 0, refreshing: null, me: null, events: null, at: 0, loading: null });
  return memory.get(config.home);
};

/** Forgets everything in memory (sign-out, and the tests). */
export function forget(config) { memory.delete(config.home); }

// ---------------------------------------------------------------------------
// Microsoft
// ---------------------------------------------------------------------------

async function call(fetchFn, url, init, ms, what) {
  try {
    return await fetchFn(url, { ...init, signal: AbortSignal.timeout(ms) });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      const e = new WorkError(`${what} took too long`, 504);
      e.timeout = true;
      throw e;
    }
    throw new WorkError(`Couldn't reach Microsoft for ${what}`, 502);
  }
}

async function readJson(res) {
  try { return await res.json(); } catch { return {}; }
}

async function form(fetchFn, url, fields, what) {
  const res = await call(fetchFn, url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  }, CALL_MS, what);
  return { ok: res.ok, status: res.status, data: await readJson(res) };
}

const codeOf = (data) => (typeof data?.error === "string" && /^[a-z_]{1,40}$/.test(data.error) ? data.error : "");

async function refresh(config, s, fetchFn) {
  const saved = readStore(config);
  if (!saved.refreshToken) throw new WorkError(NOT_CONNECTED, 401);
  const { ok, status, data } = await form(fetchFn, `${authority(s)}/token`, {
    grant_type: "refresh_token", client_id: s.clientId, refresh_token: saved.refreshToken, scope: scopes(s),
  }, "work sign-in");
  if (!ok || !data.access_token) {
    if (codeOf(data) === "invalid_grant") throw new WorkError(EXPIRED, 401);
    throw new WorkError(`Microsoft sign-in said ${status}${codeOf(data) ? ` (${codeOf(data)})` : ""}`, 502);
  }
  // Microsoft rotates refresh tokens: keep the new one.
  if (data.refresh_token && data.refresh_token !== saved.refreshToken) {
    await changeStore(config, (cur) => ({ ...cur, refreshToken: data.refresh_token }));
  }
  return { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
}

/** An access token, kept in memory until about 5 minutes before it runs out. Refreshes share one call. */
export async function accessToken(config, fetchFn = fetch) {
  const s = settings(config);
  if (!s) throw new WorkError(NOT_CONNECTED, 401);
  const m = mem(config);
  if (m.token && Date.now() < m.expires - EARLY_MS) return m.token;
  if (!m.refreshing) {
    m.refreshing = refresh(config, s, fetchFn)
      .then((t) => { m.token = t.token; m.expires = t.expires; return t.token; })
      .finally(() => { m.refreshing = null; });
  }
  return m.refreshing;
}

async function graph(config, fetchFn, path, { method = "GET", body, ms = CALL_MS, what = "Outlook" } = {}) {
  const token = await accessToken(config, fetchFn);
  const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
  if (!url.startsWith(GRAPH_ORIGIN)) throw new WorkError("Outlook sent a link somewhere else", 502);
  const res = await call(fetchFn, url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"', ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }, ms, what);
  if (!res.ok) {
    if (res.status === 401) { const m = mem(config); m.token = null; m.expires = 0; }
    // Only the status and Microsoft's short error code, never its message.
    const data = await readJson(res);
    const code = typeof data?.error?.code === "string" && /^[A-Za-z.]{1,60}$/.test(data.error.code) ? ` (${data.error.code})` : "";
    throw new WorkError(`${what} said ${res.status}${code}`, res.status === 403 ? 403 : 502);
  }
  return res.status === 202 || res.status === 204 ? {} : readJson(res);
}

async function whoAmI(config, fetchFn) {
  const m = mem(config);
  if (m.me) return m.me;
  const me = await graph(config, fetchFn, "/me?$select=displayName,mail,userPrincipalName");
  const mail = String(me.mail || me.userPrincipalName || "").toLowerCase();
  if (!mail) throw new WorkError("Outlook didn't say whose mailbox this is", 502);
  m.me = { name: String(me.displayName || ""), mail };
  return m.me;
}

const addresses = (list) => (list || []).map((r) => r?.emailAddress?.address).filter(Boolean).map((a) => String(a).toLowerCase());

/** Helpdesk emails from the last `days` days, as events. Only in memory. */
async function readMail(config, s, fetchFn) {
  const me = await whoAmI(config, fetchFn);
  const since = new Date(Date.now() - s.days * 86400000).toISOString();
  const params = new URLSearchParams({
    $filter: `from/emailAddress/address eq '${s.helpdesk}' and receivedDateTime ge ${since}`,
    $select: "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body",
    $top: "50",
  });
  const events = [];
  let url = `/me/messages?${params}`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const out = await graph(config, fetchFn, url, { what: "Outlook" });
    for (const m of out.value || []) {
      // The filter already asks for this; check again so nothing else slips in.
      if (String(m.from?.emailAddress?.address || "").toLowerCase() !== s.helpdesk) continue;
      const e = parseTicketEmail({
        messageId: m.id, subject: m.subject || "", from: s.helpdesk,
        to: addresses(m.toRecipients), cc: addresses(m.ccRecipients),
        date: m.receivedDateTime, text: String(m.body?.content || "").slice(0, BODY_MAX),
      }, me.mail);
      if (e) events.push(e);
    }
    const next = out["@odata.nextLink"];
    url = typeof next === "string" && next.startsWith(GRAPH_ORIGIN) ? next : "";
  }
  return { me, events };
}

/** The emails, from memory for about a minute; `fresh` reads them again. One read at a time. */
async function loadEvents(config, { fresh = false, fetchFn = fetch } = {}) {
  const s = settings(config);
  if (!s) throw new WorkError(NOT_CONNECTED, 401);
  const m = mem(config);
  if (!fresh && m.events && Date.now() - m.at < CACHE_MS) return { events: m.events, me: m.me, at: m.at };
  if (!m.loading) {
    m.loading = readMail(config, s, fetchFn)
      .then(({ me, events }) => { m.events = events; m.at = Date.now(); m.me = me; return { events, me, at: m.at }; })
      .finally(() => { m.loading = null; });
  }
  return m.loading;
}

// ---------------------------------------------------------------------------
// What the glasses app and the reminders use
// ---------------------------------------------------------------------------

const lists = (events, checked, now) => openTodo(buildTodo(events, checked), now);

/**
 * The ticket list for the glasses: { connected, replies, at, stale?, problem?, mine, queue }.
 * Not set up or not signed in: connected false with a problem to show (not an error).
 * If a fresh read fails, the last list is served with stale: true.
 */
export async function appWork(config, { fresh = false, fetchFn = fetch, now = new Date() } = {}) {
  let s;
  try { s = settings(config); } catch (err) { return { connected: false, replies: false, problem: safeError(err), mine: [], queue: [] }; }
  if (!s || !readStore(config).refreshToken) return { connected: false, replies: s?.replies ?? false, problem: NOT_CONNECTED, mine: [], queue: [] };
  const m = mem(config);
  try {
    const { events, at } = await loadEvents(config, { fresh, fetchFn });
    return { connected: true, replies: s.replies, at: new Date(at).toISOString(), ...lists(events, readStore(config).checked, now) };
  } catch (err) {
    const problem = safeError(err);
    if (m.events) return { connected: true, replies: s.replies, at: new Date(m.at).toISOString(), stale: true, problem, ...lists(m.events, readStore(config).checked, now) };
    if (err.status === 401) return { connected: false, replies: s.replies, problem, mine: [], queue: [] };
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

/**
 * Replies on a ticket's helpdesk email, so Lansweeper adds it to the ticket.
 * Only from a confirmed press in the glasses app; never retried.
 */
export async function reply(config, { id, messageId, text } = {}, { fetchFn = fetch, now = new Date() } = {}) {
  const s = settings(config);
  if (!s) throw new WorkError(NOT_CONNECTED, 400);
  if (!s.replies) throw new WorkError("Replies are turned off on the Mac (work.replies)", 403);
  const n = ticketId(id);
  const words = String(text ?? "").trim();
  if (!words || words.length > REPLY_MAX) throw new WorkError(`A reply is 1 to ${REPLY_MAX} characters`, 400);
  if (typeof messageId !== "string" || !messageId) throw new WorkError("Send { id, messageId, text }", 400);
  const { events } = await loadEvents(config, { fetchFn });
  if (!events.some((e) => e.id === n && e.messageId === messageId)) {
    throw new WorkError(`That email isn't on ticket #${n} any more. Refresh and try again.`, 409);
  }
  try {
    // Graph puts `comment` above the quoted email, which is exactly where
    // Lansweeper looks ("Everything above this line is added to your ticket").
    await graph(config, fetchFn, `/me/messages/${encodeURIComponent(messageId)}/reply`,
      { method: "POST", body: { comment: words }, ms: SEND_MS, what: "Sending" });
  } catch (err) {
    if (err.timeout) throw new WorkError("No answer from Outlook: it may have been sent, check the ticket before trying again", 504);
    throw err;
  }
  await changeStore(config, (cur) => ({ ...cur, replied: { ...cur.replied, [n]: now.toISOString() } }));
  mem(config).at = 0;   // the next list reads the mailbox again
  return { ok: true, id: n };
}

/** Emails the signed-in user, from and to their own address. Takes no recipient. Never retried. */
export async function sendSelf(config, { subject, text } = {}, { fetchFn = fetch } = {}) {
  const started = Date.now();
  let outcome = "failed";
  try {
    const s = settings(config);
    if (!s) throw new WorkError(NOT_CONNECTED, 400);
    if (!s.replies) throw new WorkError("Sending is turned off on the Mac (work.replies)", 403);
    const subj = String(subject ?? "").replace(/\s+/g, " ").trim();
    const body = String(text ?? "");
    if (!subj || subj.length > SUBJECT_MAX) throw new WorkError(`A subject is 1 to ${SUBJECT_MAX} characters`, 400);
    if (!body.trim() || body.length > TEXT_MAX) throw new WorkError(`The text is 1 to ${TEXT_MAX} characters`, 400);
    const me = await whoAmI(config, fetchFn);
    try {
      await graph(config, fetchFn, "/me/sendMail", { method: "POST", ms: SEND_MS, what: "Sending", body: {
        message: { subject: subj, body: { contentType: "Text", content: body }, toRecipients: [{ emailAddress: { address: me.mail } }] },
        saveToSentItems: true,
      } });
    } catch (err) {
      if (err.timeout) throw new WorkError("No answer from Outlook: it may have been sent, check your inbox before trying again", 504);
      throw err;
    }
    outcome = "sent";
    return { ok: true, to: me.mail };
  } finally {
    await audit(config, { source: "work", kind: "tool", name: "work email me", input: null, output: outcome,
      ok: outcome === "sent", ms: Date.now() - started }, fetchFn).catch(() => {});
  }
}

const DID = ["checked off", "replied", "updated", "closed"];

const isMe = (who, me) => {
  const w = String(who || "").trim().toLowerCase();
  if (!w) return false;
  return w === me.mail || (me.name && w === me.name.toLowerCase()) || w.includes(`<${me.mail}>`);
};

/**
 * What I did on tickets since a time: { since, tickets: [{ id, title, requester, state, did, notes }] }.
 * Reads the mailbox fresh, so it works with the glasses app closed. "Me" is the
 * signed-in account (its name and address).
 */
export async function workSince(config, since, now = new Date(), { fetchFn = fetch, until = null } = {}) {
  const from = new Date(since);
  if (Number.isNaN(from.getTime())) throw new WorkError("Since when? Send a date and time.", 400);
  const fromIso = from.toISOString();
  const end = (until ? new Date(until) : now).toISOString();
  const inRange = (t) => t && t >= fromIso && t < end;
  const { events, me } = await loadEvents(config, { fresh: true, fetchFn });
  const store = readStore(config);
  const tickets = new Map(buildTodo(events, store.checked).map((t) => [t.id, { t, did: new Set(), notes: [] }]));
  const entry = (id) => tickets.get(id);
  for (const [id, at] of Object.entries(store.checked)) if (inRange(at)) entry(Number(id))?.did.add("checked off");
  for (const [id, at] of Object.entries(store.replied)) if (inRange(at)) entry(Number(id))?.did.add("replied");
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!inRange(e.date)) continue;
    const x = entry(e.id);
    if (!x) continue;
    if (isMe(e.actor, me) && (e.kind === "updated" || e.kind === "closed")) x.did.add(e.kind);
    if (e.note?.text && (isMe(e.note.author, me) || e.note.email === me.mail) && !x.notes.includes(e.note.text)) x.notes.push(e.note.text);
  }
  const out = [...tickets.values()]
    .filter((x) => x.did.size || x.notes.length)
    .sort((a, b) => a.t.id - b.t.id)
    .map(({ t, did, notes }) => ({ id: t.id, title: t.title, requester: t.requester, state: t.state, did: DID.filter((d) => did.has(d)), notes }));
  return { since: fromIso, tickets: out };
}

const NY = "America/New_York";
export const nyDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: NY });

/** Midnight at the start of a New York day, as a Date. */
export function nyMidnight(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new WorkError("Send the date as YYYY-MM-DD", 400);
  for (const off of ["-05:00", "-04:00"]) {
    const t = new Date(`${date}T00:00:00${off}`);
    if (Number.isNaN(t.getTime())) break;
    const h = t.toLocaleTimeString("en-GB", { timeZone: NY, hour: "2-digit", hour12: false });
    if (nyDate(t) === date && Number(h) === 0) return t;
  }
  throw new WorkError("Send the date as YYYY-MM-DD", 400);
}

/** A New York day's ticket work (today by default). */
export async function workDay(config, dateNY = nyDate(), now = new Date(), opts = {}) {
  const start = nyMidnight(dateNY);
  const next = new Date(start.getTime() + 36 * 3600000);
  const until = nyMidnight(nyDate(next));
  return workSince(config, start, now, { ...opts, until: until < now ? until : now });
}

/** The email Doug gets: written by plain code, no AI. */
export function ticketSummary(tickets, sinceLabel) {
  const label = String(sinceLabel || "today").trim();
  const n = tickets.length;
  const subject = `Tickets ${label}: ${n ? `${n} ticket${n === 1 ? "" : "s"}` : "nothing yet"}`.slice(0, SUBJECT_MAX);
  if (!n) return { subject, text: `No ticket work found ${label}.\n` };
  const blocks = tickets.map((t) => {
    const head = `#${t.id} ${t.title}${t.requester ? ` (${t.requester})` : ""}, now ${t.state}`;
    const did = t.did.length ? `\n  Did: ${t.did.join(", ")}` : "";
    const notes = t.notes.length ? `\n  Your notes:\n${t.notes.map((x) => `  - ${x.replace(/\n+/g, "\n    ")}`).join("\n")}` : "";
    return head + did + notes;
  });
  const text = `Ticket work ${label}:\n\n${blocks.join("\n\n")}\n`;
  return { subject, text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 20)}\n[cut, too long]\n` : text };
}

// ---------------------------------------------------------------------------
// Sign-in, at the Mac: `edith work connect`
// ---------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
};
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const page = (msg) => `<!doctype html><meta charset="utf-8"><title>EDITH work sign-in</title><body style="font:18px -apple-system,sans-serif;margin:3em"><p>${escapeHtml(msg)}</p></body>`;

const openBrowser = (url) => new Promise((resolve) => { execFile("open", [url], () => resolve()); });

/** Listens on 127.0.0.1 and, where there is one, ::1, on the same random port. */
async function listenLocal(handler) {
  const v4 = createServer(handler);
  await new Promise((resolve, reject) => { v4.once("error", reject); v4.listen(0, "127.0.0.1", resolve); });
  const port = v4.address().port;
  const servers = [v4];
  const v6 = createServer(handler);
  await new Promise((resolve) => {
    v6.once("error", () => resolve());   // no IPv6 loopback, or the port is taken there: 127.0.0.1 is enough
    v6.listen(port, "::1", () => { servers.push(v6); resolve(); });
  });
  return { port, close: () => servers.forEach((x) => { x.close(); x.closeAllConnections?.(); }) };
}

/**
 * Signs in in the Mac's browser and keeps the refresh token. Returns whose
 * mailbox it is. deps: { fetchFn, open(url), timeoutMs, say(line) } for the tests.
 */
export async function connect(config, { fetchFn = fetch, open = openBrowser, timeoutMs = SIGN_IN_MS, say = () => {} } = {}) {
  const s = settings(config);
  if (!s) throw new WorkError("Set the Entra app first: edith work connect <clientId> <tenantId>", 400);
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(16));
  let done;
  const finished = new Promise((resolve, reject) => { done = { resolve, reject }; });
  let handled = false;
  let redirectUri = "";

  const server = await listenLocal(async (req, res) => {
    const answer = (status, msg) => { res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(page(msg)); };
    const u = new URL(req.url || "/", "http://localhost");
    if (req.method !== "GET" || u.pathname !== "/" || !u.searchParams.has("state")) return answer(404, "Nothing here.");
    if (u.searchParams.get("state") !== state || handled) return answer(400, "This sign-in link doesn't match. Start again with edith work connect.");
    handled = true;
    const err = u.searchParams.get("error");
    const code = u.searchParams.get("code");
    if (err || !code) {
      const why = /^[a-z_]{1,40}$/.test(err || "") ? err : "no code";
      answer(400, `Sign-in didn't finish (${why}). You can close this tab.`);
      return done.reject(new WorkError(`Sign-in didn't finish (${why})`, 400));
    }
    try {
      const { ok, status, data } = await form(fetchFn, `${authority(s)}/token`, {
        grant_type: "authorization_code", client_id: s.clientId, code, redirect_uri: redirectUri, code_verifier: verifier, scope: scopes(s),
      }, "work sign-in");
      if (!ok || !data.refresh_token) throw new WorkError(`Microsoft sign-in said ${status}${codeOf(data) ? ` (${codeOf(data)})` : ""}`, 502);
      forget(config);
      await changeStore(config, (cur) => ({ ...cur, refreshToken: data.refresh_token }));
      const m = mem(config);
      if (data.access_token) { m.token = data.access_token; m.expires = Date.now() + (Number(data.expires_in) || 3600) * 1000; }
      const me = await whoAmI(config, fetchFn);
      answer(200, `Signed in as ${me.name || me.mail}. You can close this tab.`);
      done.resolve(me);
    } catch (e) {
      answer(500, `Sign-in failed: ${safeError(e)}. You can close this tab.`);
      done.reject(e);
    }
  });
  redirectUri = `http://localhost:${server.port}`;
  const timer = setTimeout(() => done.reject(new WorkError("Sign-in timed out after 5 minutes. Run edith work connect again.", 408)), timeoutMs);
  try {
    const url = `${authority(s)}/authorize?${new URLSearchParams({
      client_id: s.clientId, response_type: "code", redirect_uri: redirectUri, response_mode: "query",
      scope: scopes(s), state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account",
    })}`;
    say(`Opening the work sign-in in the browser. If it doesn't open, paste this:\n${url}`);
    await open(url);
    return await finished;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Signs out: forgets the refresh token. Checked-off numbers stay, so the list doesn't come back. */
export async function disconnect(config) {
  forget(config);
  await changeStore(config, (cur) => ({ ...cur, refreshToken: "" }));
  return "Signed out of the work mailbox on this Mac.";
}

/** One line for `edith work status`. */
export async function status(config, { fetchFn = fetch } = {}) {
  let s;
  try { s = settings(config); } catch (err) { return safeError(err); }
  if (!s) return NOT_CONNECTED;
  const store = readStore(config);
  if (!store.refreshToken) return NOT_CONNECTED;
  const me = await whoAmI(config, fetchFn);
  return `Signed in as ${me.name ? `${me.name} <${me.mail}>` : me.mail}. Replies ${s.replies ? "on" : "off"}. ` +
    `${Object.keys(store.checked).length} checked off, ${Object.keys(store.replied).length} replied on record.`;
}
