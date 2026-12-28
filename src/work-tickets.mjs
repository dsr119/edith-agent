// IU19 Lansweeper helpdesk emails to a to-do list. A port of the glasses app's
// g2/src/work/tickets.ts (ProShopAppV1C), which now only draws what this builds.
// Pure functions: no network, no disk.
//
// Every helpdesk email carries the ticket number in its subject ("[[TIC #1478]] Title")
// and one event line in its body:
//   "<who> opened ticket 1478 under the type IT Support."        (team-wide, unassigned)
//   "<who> updated ticket 1478. The state is currently set to In Progress."
//   "The state of ticket 1478 was set to Closed."
// followed by the note history, newest first.
//
// Mail:   { subject, from, to: [address], cc: [address], date: ISO, text, messageId }
// Event:  { id, title, kind: opened|updated|closed, state, requester, actor, type, toMe, note: { author, date, text } | null, date, messageId }
// Ticket: { id, title, state, requester, type, mine, note, opened, updated, done }

const SUBJECT = /\[\[TIC #(\d+)\]\]\s*(.*)$/;
const AUTO_REPLY = /^\s*(RE:\s*)?Automatic reply:/i;
const LINE = "### Everything above this line is added to your ticket ###";
const STATES = ["In Progress", "Awaiting Reply", "Closed"];

const email = (s) => (String(s).match(/<([^>]+)>/)?.[1] ?? String(s)).trim().toLowerCase();

/** Lines of the body, trimmed, blanks dropped. Graph's HTML-to-text and Outlook differ on whitespace. */
const lines = (text) =>
  String(text || "").replace(/\r/g, "").split("\n").map((l) => l.replace(/[\u00a0\ufeff]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);

/** End of a note: Lansweeper's footer, a quoted Outlook reply, or the next note header. */
const NOTE_END = /^(\[newlogo|\[Lansweeper|Helpdesk Solution$|Powered By Lansweeper$|_{8,}|From: .*<[^>]+@[^>]+>$|-----Original Message|NOTICE OF CONFIDENTIALITY|Get Outlook for)/i;

// The helpdesk files a person's out-of-office message as a note that starts like this.
const AWAY = /^Automat(ed|ic) reply\b/i;

/** The note history, newest first, without out-of-office messages. Lansweeper repeats it in every email. */
function noteHistory(ls) {
  const out = [];
  for (let i = 0; i < ls.length - 1; i++) {
    const from = ls[i].match(/^From: (.+?) <([^>]+)>$/);
    const date = ls[i + 1].match(/^Date: (.+)$/);
    if (!from || !date) continue;
    const body = [];
    for (let j = i + 2; j < ls.length && !NOTE_END.test(ls[j]); j++) {
      if (/^\[cid:/.test(ls[j])) continue;
      body.push(ls[j]);
    }
    if (AWAY.test(body[0] || "")) continue;
    const author = from[1].replace(/^\[Internal\]\s*/, "");
    out.push({ author, email: from[2].trim().toLowerCase(), date: date[1], text: maskSecrets(body.join("\n")) });
  }
  return out;
}

/** "Mon, 23 Nov 2026 12:40:56 (UTC -05:00)" as an ISO time, or null. */
export function noteTime(s) {
  const m = String(s).match(/(\d{1,2} \w{3} \d{4} \d{2}:\d{2}:\d{2}) \(UTC ([+-]\d{2}):?(\d{2})\)/);
  const t = m && new Date(`${m[1]} ${m[2]}${m[3]}`);
  return t && !Number.isNaN(t.getTime()) ? t.toISOString() : null;
}

/**
 * Some tickets carry student usernames and passwords. Hides the value after
 * "password", "passcode", "pw" or "pin" (with "is", ":" or "="). Best effort:
 * it can't catch a password written any other way.
 */
export function maskSecrets(text) {
  return String(text ?? "").replace(/\b(passwords?|passcodes?|pw|pins?)(\s*(?:is\b\s*|[:=]\s*))(?!••••)\S+/gi, "$1$2••••");
}

/**
 * One helpdesk email to an event, or null for anything else (other mail).
 * me: my address, or [address, name] when a forward lists people by name.
 * An out-of-office reply only counts when it carries the helpdesk's event line
 * (some carry a real "set to Closed"); its own words are never the note.
 */
export function parseTicketEmail(m, me) {
  const subject = String(m.subject || "");
  const auto = AUTO_REPLY.test(subject) || /^\s*(re:\s*)?(fw|fwd):\s*(re:\s*)?Automatic reply:/i.test(subject);
  const subj = subject.match(SUBJECT);
  if (!subj) return null;
  const id = Number(subj[1]);
  const ls = lines(m.text);
  const start = ls.indexOf(LINE);
  const head = ls.slice(start + 1, start + 12);

  const field = (name) => head.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2).trim() || null;
  let kind = null;
  let state = "Open";
  let type = null;
  for (const l of head) {
    let x;
    if ((x = l.match(new RegExp(`opened ticket ${id} under the type (.+?)\\.?$`)))) {
      kind = "opened";
      type = x[1];
      break;
    }
    if ((x = l.match(new RegExp(`updated ticket ${id}\\. The state is currently set to (.+?)\\.?$`)))) {
      state = STATES.find((s) => s === x[1]) ?? "In Progress";
      kind = state === "Closed" ? "closed" : "updated";
      break;
    }
    // Usually "... was set to Closed", but Lansweeper writes other states this way too.
    if ((x = l.match(new RegExp(`The state of ticket ${id} was set to (.+?)\\.?$`)))) {
      state = STATES.find((s) => s === x[1]) ?? "In Progress";
      kind = state === "Closed" ? "closed" : "updated";
      break;
    }
  }
  if (!kind) return null;

  const mine = (Array.isArray(me) ? me : [me]).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
  const to = (m.to || []).map(email);
  const cc = (m.cc || []).map(email);
  // Team-wide notices go to every agent; an email to me alone (or cc) means I'm on the ticket.
  const toMe = [...to, ...cc].some((a) => mine.includes(a)) && to.length < 3;
  const notes = noteHistory(ls.slice(start + 1));

  return {
    id,
    title: maskSecrets(subj[2].trim() || "(no subject)"),
    kind,
    state,
    requester: field("User"),
    actor: field("From"),
    type,
    toMe: toMe && kind !== "opened",
    note: auto ? null : notes[0] ?? null,
    notes,
    auto,
    date: m.date,
    messageId: m.messageId,
  };
}

/**
 * Folds events into one item per ticket. The newest email sets the state, title and note.
 * `checked` holds the time I checked each ticket off; a later update (someone replied)
 * puts it back on the list.
 */
export function buildTodo(events, checked = {}) {
  const byId = new Map();
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    const t = byId.get(e.id);
    if (!t) {
      byId.set(e.id, {
        id: e.id, title: e.title, state: e.state, requester: e.requester, type: e.type, mine: e.toMe,
        note: e.note, opened: e.date, updated: e.date, done: false,
      });
      continue;
    }
    // An out-of-office reply's subject is the person's, not the ticket's.
    if (!e.auto) t.title = e.title || t.title;
    t.requester = t.requester ?? e.requester;
    t.type = t.type ?? e.type;
    t.mine ||= e.toMe;
    // A late-arriving "opened" email must not reopen a ticket that's further along.
    if (e.kind !== "opened" || t.state === "Open") t.state = e.state;
    t.note = e.note ?? t.note;
    t.updated = e.date;
  }
  const out = [...byId.values()];
  for (const t of out) t.done = t.state === "Closed" || (checked[t.id] !== undefined && checked[t.id] >= t.updated);
  return out;
}

/**
 * What's left to do. Mine: everything I'm on that isn't closed or checked off.
 * Queue: new unassigned tickets from the last few days. The team gets no email when
 * someone else picks one up, so older queue items would only be noise.
 */
export function openTodo(tickets, now, queueDays = 3) {
  const since = new Date(now.getTime() - queueDays * 86400000).toISOString();
  const newest = (a, b) => b.updated.localeCompare(a.updated);
  const open = tickets.filter((t) => !t.done);
  return {
    // Waiting on the other person goes to the bottom of my list.
    mine: open.filter((t) => t.mine).sort((a, b) => Number(a.state === "Awaiting Reply") - Number(b.state === "Awaiting Reply") || newest(a, b)),
    queue: open.filter((t) => !t.mine && t.state === "Open" && t.updated >= since).sort(newest),
  };
}
