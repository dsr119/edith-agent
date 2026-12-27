// "Email me what I did on tickets", the part that touches ticket content.
//
// Doug's employer was promised that ticket titles, names, notes and the email
// built from them never reach a disk, a log, the database, a phone alert or an
// AI model. So they exist only inside this function, while one summary is built
// and sent from Doug's work account to that same account (work.mjs, plain code,
// no model). What comes out is a result code and a count: nothing here is
// logged, and an error is turned into a code and dropped, because its message
// could quote a ticket.
const DAY = 86_400_000;
const NY = "America/New_York";
const NOT_CONNECTED = /n[o']t connected|sign.?in|signed in/i;

const loadWork = () => import("./work.mjs");

/** Midnight at the start of `now`'s day in New York, in summer and winter time. */
export function nyMidnight(now) {
  const day = now.toLocaleDateString("en-CA", { timeZone: NY });
  for (const offset of ["-04:00", "-05:00"]) {
    const t = new Date(`${day}T00:00:00${offset}`);
    if (t.toLocaleString("en-CA", { timeZone: NY, hourCycle: "h23", hour: "2-digit" }) === "00") return t;
  }
  return new Date(`${day}T00:00:00-05:00`);
}

function sinceLabel(from, now, first) {
  if (first) return "today";
  const time = from.toLocaleTimeString("en-US", { timeZone: NY, hour: "numeric", minute: "2-digit" });
  const day = (d) => d.toLocaleDateString("en-CA", { timeZone: NY });
  return day(from) === day(now) ? `${time} today` : `${from.toLocaleDateString("en-US", { timeZone: NY, weekday: "short" })} ${time}`;
}

const didSomething = (t) => (Array.isArray(t?.did) ? t.did.length > 0 : Boolean(String(t?.did ?? "").trim()));

function within(promise, limit) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), limit); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const codeFor = (err, otherwise) =>
  (err?.code === "not_connected" || NOT_CONNECTED.test(String(err?.message || "")) ? "not_connected" : otherwise);

/**
 * since: when the last summary's work began to be read, or null. beforeSend
 * runs just before the email goes out, so a crash in the middle is noticed.
 * Never throws. Resolves to { result: "sent", count, began } or { result } with
 * nothing | not_connected | load_failed | rejected (surely not sent) | unknown.
 */
export async function sendTicketSummary(config, { since = null, now = new Date(), beforeSend = async () => {}, work = loadWork, timeoutMs = 60_000 } = {}) {
  let mod;
  try { mod = await work(); } catch { return { result: "not_connected" }; }

  let mail, count;
  try {
    const from = since ? new Date(Math.max(Date.parse(since), now.getTime() - 7 * DAY)) : nyMidnight(now);
    const { tickets } = await within(mod.workSince(config, from), timeoutMs);
    const mine = tickets.filter(didSomething);
    if (!mine.length) return { result: "nothing" };
    count = mine.length;
    mail = await mod.ticketSummary(mine, sinceLabel(from, now, !since));
    await beforeSend();
  } catch (err) { return { result: codeFor(err, "load_failed") }; }

  try { await within(mod.sendSelf(config, { subject: mail.subject, text: mail.text }), timeoutMs); }
  catch (err) { return { result: err?.notSent === true ? "rejected" : codeFor(err, "unknown") }; }
  return { result: "sent", count, began: now.toISOString() };
}
