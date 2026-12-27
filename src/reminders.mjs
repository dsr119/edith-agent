// What happens when Doug gets to a place or leaves it (places.mjs): a reminder,
// an email to himself of what he did on tickets, his to-dos, or his briefing.
//
// Those four are all there is. None of them has a recipient, so whatever sets a
// location off, and whoever talked EDITH into a rule, it can only reach Doug.
//
// An arrival is saved together with the work it asks for (a job), and the work
// runs after that. So a job survives a restart or a dead connection: the bridge
// looks for unfinished ones every 30 seconds.
import { audit } from "./audit.mjs";
import { buildBriefing } from "./briefing.mjs";
import { notify } from "./notify.mjs";
import { applyFix, applyPing, findPlace, hasSpot, HOUR, MIN, readState, withState } from "./places.mjs";
import { sendTicketSummary } from "./ticket-summary.mjs";
import { listTodos } from "./todo.mjs";

const NY = "America/New_York";
const DAY = 24 * HOUR;
const GAP_MIN = 30;
const MAX_RULES = 50;
const MAX_TEXT = 200;
const LEASE_MS = 3 * MIN;
const BACKOFF_MIN = [1, 2, 5, 15, 30, 60];
const GIVE_UP_MS = { remind: HOUR, todos: HOUR, briefing: HOUR, tickets: 7 * DAY };
const PUSH_FOR_MS = HOUR;
const KINDS = Object.keys(GIVE_UP_MS);

const iso = (n) => new Date(n).toISOString();
const ms = (s) => (s ? Date.parse(s) : 0);
const backoff = (tries) => BACKOFF_MIN[Math.min(tries, BACKOFF_MIN.length) - 1] * MIN;
const clock = (at) => new Date(at).toLocaleTimeString("en-US", { timeZone: NY, hour: "numeric", minute: "2-digit" });

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function dayNumber(word) {
  const i = word.length >= 3 ? DAY_NAMES.findIndex((d) => d.toLowerCase().startsWith(word)) : -1;
  if (i < 0) throw new Error(`I don't know the day "${word}". Try mon-fri, weekdays, weekends or sat,sun`);
  return i + 1;
}

/** "mon-fri", "weekdays", "sat,sun" -> [1..7], Monday first; null for every day. */
export function parseDays(v) {
  if (!v) return null;
  const days = new Set();
  for (const part of String(v).toLowerCase().split(",").map((s) => s.trim()).filter(Boolean)) {
    if (/^weekdays?$/.test(part)) [1, 2, 3, 4, 5].forEach((d) => days.add(d));
    else if (/^weekends?$/.test(part)) [6, 7].forEach((d) => days.add(d));
    else {
      const [from, to = from] = part.split("-").map((s) => dayNumber(s.trim()));
      for (let d = from; ; d = (d % 7) + 1) { days.add(d); if (d === to) break; }
    }
  }
  return days.size && days.size < 7 ? [...days].sort() : null;
}

function parseBetween(v) {
  if (!v) return { from: null, to: null };
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(v).trim());
  if (!m || Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59) {
    throw new Error("Give the times like 08:00-17:00");
  }
  const from = `${m[1].padStart(2, "0")}:${m[2]}`, to = `${m[3].padStart(2, "0")}:${m[4]}`;
  if (from === to) throw new Error("The two times are the same");
  return { from, to };
}

const time12 = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};

function sayDays(days) {
  if (days.length > 2 && days.every((d, i) => !i || d === days[i - 1] + 1)) return `${DAY_NAMES[days[0] - 1]} to ${DAY_NAMES[days.at(-1) - 1]}`;
  const names = days.map((d) => DAY_NAMES[d - 1]);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

const willDo = ({ kind, text, tag }) => ({
  remind: `I'll remind you: "${text}"`,
  tickets: "I'll email you what you did on tickets",
  todos: `I'll show you your ${tag ? `${tag} ` : ""}to-dos`,
  briefing: "I'll give you your briefing",
}[kind]);

export function describe(rule, placeName) {
  const when = [rule.days && sayDays(rule.days), rule.from && `between ${time12(rule.from)} and ${time12(rule.to)}`].filter(Boolean).join(" ");
  return `${rule.once ? "next time" : "every time"} you ${rule.event === "arrive" ? "get to" : "leave"} ${placeName}, ${when ? `${when}, ` : ""}${willDo(rule.action)}.`;
}

const placeName = (state, id) => state.places.find((p) => p.id === id)?.name || "a deleted place";
const open = (state) => state.rules.filter((r) => !r.doneAt);

export function speakRules(state) {
  return open(state).map((r) => `#${r.id}${r.paused ? " (paused)" : ""}: ${describe(r, placeName(state, r.placeId))}`).join("\n") || "No place reminders yet.";
}

export async function addRule(config, { event, place, action = {}, once, days, between } = {}, now = Date.now()) {
  if (event !== "arrive" && event !== "leave") throw new Error('Say "arrive" or "leave"');
  if (!KINDS.includes(action.kind)) {
    throw new Error("A place reminder can only remind you, email you your ticket summary, show your to-dos or give your briefing.");
  }
  const text = String(action.text || "").replace(/\s+/g, " ").trim();
  if (action.kind === "remind" && !text) throw new Error("What should I remind you of?");
  if (text.length > MAX_TEXT) throw new Error(`Keep the reminder under ${MAX_TEXT} characters`);
  const tag = String(action.tag || "").trim().replace(/^#/, "").toLowerCase();
  const limits = { days: parseDays(days), ...parseBetween(between) };
  return withState(config, (state) => {
    const p = findPlace(state, place);
    if (open(state).length >= MAX_RULES) throw new Error(`That's ${MAX_RULES} place reminders. Delete one first`);
    const rule = {
      id: state.next.rule++, event, placeId: p.id, once: once ?? action.kind === "remind", ...limits, gapMin: GAP_MIN,
      action: { kind: action.kind, ...(action.kind === "remind" ? { text } : {}), ...(action.kind === "todos" && tag ? { tag } : {}) },
      paused: false, last: null, doneAt: null, at: iso(now),
    };
    state.rules.push(rule);
    const say = [`Set, #${rule.id}: ${describe(rule, p.name)}`];
    if (event === "arrive" && state.here[p.id]?.in) say.push("You're there now, so it starts with your next arrival.");
    if (!p.shortcut[event]) {
      say.push(hasSpot(p)
        ? "For now this works while EDITH is open. To cover a locked phone, add the iPhone Shortcut: EDITH settings, Places."
        : `EDITH can't notice ${p.name} yet. On your phone, in EDITH settings, Places: save the spot when you're there, or add the iPhone Shortcut.`);
    }
    return say.join(" ");
  });
}

function findRule(state, id) {
  const n = Number(String(id ?? "").replace("#", ""));
  const rule = open(state).find((r) => r.id === n);
  if (!rule) throw new Error(`No reminder #${n || "?"}.`);
  return rule;
}

export async function setPaused(config, id, paused) {
  return withState(config, (state) => {
    const r = findRule(state, id);
    r.paused = paused;
    return paused ? `Paused #${r.id}.` : `#${r.id} is on again.`;
  });
}

export async function removeRule(config, id) {
  return withState(config, (state) => {
    const r = findRule(state, id);
    state.rules = state.rules.filter((x) => x !== r);
    // What it had already started stops too, unless there is something to show.
    state.jobs = state.jobs.filter((j) => j.ruleId !== r.id || j.status !== "pending" || j.lease);
    return `Deleted #${r.id}.`;
  });
}

// ---------------------------------------------------------------------------
// Arriving and leaving
// ---------------------------------------------------------------------------

function fits(rule, at) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: NY, weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const t = `${parts.hour}:${parts.minute}`;
  let day = DAY_NAMES.indexOf(parts.weekday) + 1;
  if (rule.from) {
    const overnight = rule.from > rule.to;
    if (overnight ? t < rule.from && t >= rule.to : t < rule.from || t >= rule.to) return false;
    if (overnight && t < rule.to) day = day === 1 ? 7 : day - 1;   // 1 AM belongs to the evening before
  }
  return !rule.days || rule.days.includes(day);
}

function newJob(state, rule, now) {
  const job = {
    id: state.next.job++, ruleId: rule.id, event: rule.event, place: placeName(state, rule.placeId), action: rule.action, at: iso(now),
    status: "pending", tries: 0, nextTry: iso(now), lease: null, sending: null,
    say: null, pushed: false, pushTries: 0, pushAt: null, seen: false, warned: false,
  };
  if (rule.action.kind === "remind") speak(job, rule.action.text, now);
  state.jobs.push(job);
  return job;
}

function speak(job, text, now) {
  Object.assign(job, { say: { kind: job.action.kind, text, at: iso(now) }, pushed: false, pushTries: 0, pushAt: null, seen: false });
}

/** Queues what these arrivals and departures ask for. Runs inside withState. */
export function fire(state, events, now = Date.now()) {
  let ran = 0;
  for (const e of events) {
    for (const r of state.rules) {
      if (r.event !== e.event || r.placeId !== e.placeId || r.paused || r.doneAt) continue;
      if (now - ms(r.last) < r.gapMin * MIN || !fits(r, now)) continue;
      r.last = iso(now);
      if (r.once) r.doneAt = iso(now);
      ran++;
      const waiting = r.action.kind === "tickets" && state.jobs.find((j) => j.action.kind === "tickets" && j.status === "pending");
      if (waiting) waiting.nextTry = iso(now);   // one email covers both trips
      else newJob(state, r, now);
    }
  }
  state.jobs = state.jobs.filter((j) => j.status === "pending" || now - ms(j.at) < 7 * DAY);
  state.rules = state.rules.filter((r) => !r.doneAt || now - ms(r.doneAt) < 30 * DAY);
  return ran;
}

/** Where the phone is, from the glasses app. */
export const reportFix = (config, fix, now = Date.now()) =>
  withState(config, (state) => ({ ran: fire(state, applyFix(state, fix, now), now) }));

/** "Arrived" or "left", from an iPhone Shortcut. */
export const reportPing = (config, placeId, event, now = Date.now()) =>
  withState(config, (state) => {
    const events = applyPing(state, placeId, event, now);
    return { place: placeName(state, placeId), ran: fire(state, events, now) };
  });

// ---------------------------------------------------------------------------
// Doing the work
// ---------------------------------------------------------------------------

const TICKETS = {
  nothing: "Nothing new on tickets since your last summary, so I didn't send an email.",
  not_connected: "Your ticket summary is waiting. Work email isn't connected, so nothing was sent. I'll keep trying.",
  failed: "Your ticket summary is waiting. I couldn't reach your work email, so nothing was sent. I'll keep trying.",
  unknown: `I couldn't confirm your ticket summary was sent. Check your work inbox. If it isn't there, say "send my ticket summary again".`,
  gaveUp: (at) => `I gave up on a ticket summary from ${new Date(at).toLocaleDateString("en-US", { timeZone: NY, weekday: "long" })}. Nothing was sent.`,
};
const count = (n) => `${n} ticket${n === 1 ? "" : "s"}`;

// { end: "done" | "failed" | null (try again), say, silent, note, error, wait, since }
async function doTickets(config, job, now, { fetchFn, sendSummary }) {
  // It stopped while an email was going out, so nobody knows whether it went.
  const r = job.sending ? { result: "unknown" } : await sendSummary(config, {
    since: readState(config).tickets.since, now: new Date(now), fetchFn,
    beforeSend: () => withState(config, (state) => { const j = state.jobs.find((x) => x.id === job.id); if (!j) throw new Error("deleted"); j.sending = iso(now); }),
  });
  switch (r.result) {
    case "sent": return { end: "done", say: `I emailed you your ticket summary: ${count(r.count)}.`, note: `Emailed ${count(r.count)}`, since: r.began };
    case "nothing": return { end: "done", silent: true, say: TICKETS.nothing, note: "Nothing new" };
    // The reply was probably lost after the email went, so sending again would double it. The
    // marker hasn't moved: if it didn't go, the next summary has the same work in it.
    case "unknown": return { end: "failed", say: TICKETS.unknown, error: "unknown" };
    case "not_connected": return { wait: TICKETS.not_connected, warnAfter: 1, error: "not_connected" };
    default: return { wait: TICKETS.failed, warnAfter: 3, error: r.result };
  }
}

async function doJob(config, job, now, deps) {
  const { kind, tag } = job.action;
  try {
    if (kind === "tickets") return await doTickets(config, job, now, deps);
    if (kind === "remind") return { end: "done", note: "Reminded" };
    if (kind === "todos") {
      const rows = await listTodos(config, { tag, limit: 20 }, deps.fetchFn);
      if (!rows.length) return { end: "done", silent: true, say: `Nothing on your ${tag ? `${tag} ` : ""}to-do list.`, note: "No to-dos" };
      return { end: "done", say: `Your ${tag ? `${tag} ` : ""}to-dos:\n${rows.map((r) => r.title).join("\n")}`, note: `${rows.length} to-dos` };
    }
    const text = await buildBriefing(config, { now: new Date(now), fetchFn: deps.fetchFn });
    return { end: "done", say: text.replace(/^Good morning\. /, ""), note: "Briefing" };
  } catch (err) {
    return { error: kind === "tickets" ? "load_failed" : err.message };
  }
}

/** Writes down how a job went. Returns what to say about it now. */
function settle(state, id, r, now) {
  const job = state.jobs.find((j) => j.id === id);
  if (!job) return { say: r.say || r.wait || "", over: false };
  const kind = job.action.kind;
  job.lease = null;
  job.sending = null;
  job.tries++;
  if (r.since) state.tickets.since = r.since;
  if (r.end) {
    job.status = r.end;
    if (r.silent) job.seen = job.pushed = true;
    else if (r.say && kind !== "remind") speak(job, r.say, now);
    return { say: r.say || "", over: true };
  }
  if (now - ms(job.at) >= GIVE_UP_MS[kind]) {
    job.status = "failed";
    const say = kind === "tickets" ? TICKETS.gaveUp(job.at) : `I couldn't get your ${kind === "todos" ? "to-dos" : "briefing"}.`;
    speak(job, say, now);
    return { say, over: true };
  }
  job.nextTry = iso(now + backoff(job.tries));
  if (r.wait && !job.warned && job.tries >= r.warnAfter) { job.warned = true; speak(job, r.wait, now); }
  return { say: r.wait || `That didn't work: ${r.error}. I'll keep trying.`, over: false };
}

const logEnd = (config, job, r, fetchFn) => audit(config, {
  source: "places", kind: "alert", agent: "edith", name: `when ${job.action.kind}`,
  input: { rule: job.ruleId, event: job.event }, output: r.note || null, ok: r.end !== "failed" && !r.error, error: r.error || null,
}, fetchFn).catch(() => {});

// Alerts pass through ntfy.sh: no place name ever, and no details unless Doug turned them on.
const NEUTRAL = {
  remind: `You have a reminder. Say "Hey Even, what's my reminder?"`,
  todos: `Your to-do list is ready. Say "Hey Even, what's my reminder?"`,
  briefing: `Your briefing is ready. Say "Hey Even, what's my reminder?"`,
};

async function pushAll(config, now, fetchFn) {
  const due = await withState(config, (state) => {
    const list = state.jobs.filter((j) => j.say && !j.pushed && now >= ms(j.pushAt));
    for (const j of list) {
      if (now - ms(j.say.at) > PUSH_FOR_MS) { j.pushed = true; continue; }
      j.pushAt = iso(now + backoff(++j.pushTries));
    }
    return list.filter((j) => !j.pushed).map((j) => ({ id: j.id, ...j.say }));
  });
  for (const p of due) {
    const message = config.alerts.details ? p.text : NEUTRAL[p.kind] || p.text;   // the ticket lines hold no details
    const sent = await notify(config, { message, title: "EDITH" }, fetchFn).then(() => true, () => false);
    if (!sent) continue;
    await withState(config, (state) => { const j = state.jobs.find((x) => x.id === p.id); if (j?.say?.at === p.at) j.pushed = true; });
  }
}

/** Takes one unfinished job, so the bridge and the CLI never do the same one. */
function lease(state, now, only) {
  const job = state.jobs.find((j) => j.status === "pending" && (only ? j.id === only : now >= ms(j.nextTry)) && now - ms(j.lease) > LEASE_MS);
  if (!job) return null;
  job.lease = iso(now);
  return structuredClone(job);
}

async function runOne(config, now, deps, only) {
  const job = await withState(config, (state) => lease(state, now, only));
  if (!job) return null;
  const r = await doJob(config, job, now, deps);
  const out = await withState(config, (state) => settle(state, job.id, r, now));
  if (out.over) await logEnd(config, job, r, deps.fetchFn);
  return out;
}

const depsOf = ({ fetchFn = fetch, sendSummary = sendTicketSummary } = {}) => ({ fetchFn, sendSummary });

let running = Promise.resolve();

/** Everything that's due: the work, then the phone alerts. One run at a time; a second call runs after the first. */
export function runJobs(config, { now = Date.now(), ...deps } = {}) {
  const run = async () => {
    const state = readState(config);
    if (!state.jobs.some((j) => j.status === "pending" || (j.say && !j.pushed))) return;
    await pushAll(config, now, depsOf(deps).fetchFn);   // a plain reminder shouldn't wait for slower work
    while (await runOne(config, now, depsOf(deps))) { /* next */ }
    await pushAll(config, now, depsOf(deps).fetchFn);
  };
  const next = running.then(run);
  running = next.catch(() => {});
  return next;
}

/** "Try #3 now": the same work, without using the reminder up. Doug hears the answer here, so there's no alert. */
export async function tryRule(config, id, { now = Date.now(), ...deps } = {}) {
  const job = await withState(config, (state) => {
    const rule = findRule(state, id);
    const waiting = rule.action.kind === "tickets" && state.jobs.find((j) => j.action.kind === "tickets" && j.status === "pending");
    return structuredClone(waiting || newJob(state, rule, now));
  });
  if (job.action.kind === "remind") {
    await runOne(config, now, depsOf(deps), job.id);
    await quiet(config, job.id);
    return job.action.text;
  }
  const out = await runOne(config, now, depsOf(deps), job.id);
  if (!out) return "That one is already running.";
  await quiet(config, job.id);
  return out.say;
}

const quiet = (config, id) => withState(config, (state) => {
  const j = state.jobs.find((x) => x.id === id);
  if (j) Object.assign(j, { seen: true, pushed: true, warned: true });
});

// ---------------------------------------------------------------------------
// Showing them
// ---------------------------------------------------------------------------

/** Not dealt with yet, from the last day, newest first. */
export const recentItems = (state, now = Date.now()) => state.jobs
  .filter((j) => j.say && !j.seen && now - ms(j.say.at) < DAY)
  .sort((a, b) => b.say.at.localeCompare(a.say.at) || b.id - a.id)
  .map((j) => ({ id: j.id, kind: j.say.kind, place: j.place, event: j.event, text: j.say.text, at: j.say.at }));

export const markSeen = (config, id) => withState(config, (state) => {
  const j = state.jobs.find((x) => x.id === Number(id));
  if (j) j.seen = true;
  return { ok: true };
});

/** "What's my reminder?" Says them and marks them seen. */
export async function speakRecent(config, now = Date.now()) {
  return withState(config, (state) => {
    const items = recentItems(state, now);
    for (const j of state.jobs) if (items.some((i) => i.id === j.id)) j.seen = true;
    return items.map((i) => `${i.event === "arrive" ? "At" : "Leaving"} ${i.place}, ${clock(i.at)}: ${i.text}`).join("\n") || "No place reminders in the last day.";
  });
}
