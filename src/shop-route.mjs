// Which way a glasses request goes: straight to the shop's EDITH function
// (one call, ~1.5-3.5 s) or to OpenClaw (two model calls around the shop, 4-7 s,
// but it knows texts, email, to-dos, spec sheets and everything else).
//
// Pure: everything it needs comes in `ctx`. First match wins, and when it
// isn't clearly a shop request it goes to OpenClaw, which can still reach the
// shop itself.
//
//   ctx.last     { by: "shop" | "openclaw", reply, done, at } the last answer Doug got
//   ctx.pending  { asked, savedAt } | null: the shop is waiting on this question
//   ctx.recentText what was said lately (names in it count for "tickets")
//   ctx.busy     an OpenClaw turn is still running
//   ctx.now      ms
const FIVE_MIN = 5 * 60 * 1000;

const DAY = "today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const DAYNAME = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";

// Things only OpenClaw does. "Pitch Black" is a Storm ball Doug orders often, not a spec.
export const OTHER = /\b(?:text(?:s|ed|ing)?|i?messages?|messaging|e-?mails?|inbox|to-?\s?dos?|my (?:\w+ )?list|punchlist|remind(?:er)?s?|remember|specs?|spec.s|specks?|specifications?|spans?|pitch(?:es)?|notify|alerts?|brief(?:ing)?|weather|credits|projects?|calendar|web|website|internet|google|news|show me|pull up|bring up|send|reply|tell \w+|let \w+(?: \w+)? know|call|iu ?-?19|main building|work tickets?|help ?desk|classroom|school|laptop|chromebook|printer|when i (?:get|leave|arrive))\b/i;
const PITCH_BLACK = /\bpitch[\s-]?black\b/gi;
const META = /^(?:why|did you|have you|are you|try (?:that )?again)\b/i;
const ANSWERY = /^(?:it.?s|he.?s|she.?s|that.?s|no|yes|yeah|yep|the one|and|also|but|or)\b/i;
const TICKETS = /\btickets?\b/i;
export const STRONG = new RegExp(String.raw`\b(?:appointments?|appts?|work ?orders?|invoices?|pro ?shop|at the shop|(?:re-?)?drill(?:ed|ing)?|plug(?:ged|ging)?|resurfac\w*|bowling balls?|open(?:ings?| slots?)|what.s open)\b|\border(?:s|ed)?\b.*\b(?:status|ball|shoes|pound|come in|in yet)\b|\bstatus\b.*\border\b|\bbook\b.*\b(?:${DAY}|at \d)`, "i");
// "What about tomorrow?", "and at South Side?": the same question for another day or shop.
const SAME_AGAIN = new RegExp(String.raw`^(?:and|ok(?:ay)?|so|then)?[\s,]*(?:(?:what|how) about|and)?[\s,]*(?:on|at|for|the)?\s*(?:${DAY}|(?:this|next) (?:week|weekend|${DAYNAME})|the weekend|valley|south ?side)\W*$`, "i");
const FIRE_DRILL = /\bfire drills?\b/gi;
export const REF = new RegExp(String.raw`\b(?:that|this|those|these|the same|the last)\b(?! (?:morning|afternoon|evening|week|weekend|month|${DAYNAME}))`, "i");
const PRONOUN = /\b(?:it|he|she|his|her|him)\b/i;
const QUESTION_START = /^(?:what|who|whom|whose|when|where|which|why|how|is|are|was|were|can|could|do|does|did|will|would|should|any)\b/i;
const CHANGE_START = /^(?:change|move|make|resched\w*|cancel|delete|remove|mark|set|put|add|update|switch|push|book|undo|drop|bump)\b/i;

export const normalise = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function capitalisedNames(text) {
  const words = String(text).split(/\s+/).slice(1);
  return words.map((w) => w.replace(/['’]s?$|[^A-Za-z'’]+$/g, "").replace(/['’]s?$/, "").replace(/[^A-Za-z]/g, ""))
    .filter((w) => /^[A-Z][a-z]+$/.test(w));
}

/** -> { to: "shop" | "openclaw", why, fresh, resume } */
export function routeShop(text, { last = null, pending = null, recentText = "", busy = false, now = Date.now() } = {}) {
  const said = String(text || "").trim();
  const words = said.split(/\s+/).filter(Boolean);
  const live = Boolean(last && last.by === "shop" && now - last.at < FIVE_MIN);
  const openclaw = (why) => ({ to: "openclaw", why, fresh: false, resume: false });
  const shop = (why, fresh = false) => ({ to: "shop", why, fresh, resume: live });

  if (!said) return openclaw("empty");
  if (busy) return openclaw("busy");
  if (words.length > 80) return openclaw("long");
  const plain = said.replace(PITCH_BLACK, "ball");
  if (OTHER.test(plain)) return openclaw("other");
  if (META.test(said)) return openclaw("meta");

  const strong = STRONG.test(plain.replace(FIRE_DRILL, " "));

  const waiting = Boolean(pending && now - pending.savedAt < FIVE_MIN);
  const thatQuestion = waiting && Boolean(last && (last.by === "shop"
    || (pending.asked && normalise(last.reply).includes(normalise(pending.asked)))));
  if (thatQuestion) {
    if (QUESTION_START.test(said) && !strong) return openclaw("new question while the shop waits");
    return shop("answering the shop");
  }

  if (last && last.by === "openclaw" && /\?\s*$/.test(String(last.reply || "")) && now - last.at < FIVE_MIN) {
    return openclaw("answering OpenClaw");
  }
  if (live && SAME_AGAIN.test(said)) return shop("same question again");
  if (ANSWERY.test(said) && !live) return openclaw("follow-up");

  if (TICKETS.test(said)) {
    const recent = normalise(recentText).split(" ");
    const known = live && capitalisedNames(said).some((n) => recent.includes(n.toLowerCase()));
    return known ? shop("ticket in the shop chat") : openclaw("tickets");
  }

  if (strong) {
    if (REF.test(said) && !live) return openclaw("refers back");
    return shop("shop words", Boolean(pending));
  }

  if (live && words.length <= 14 && (REF.test(said) || PRONOUN.test(said)) && (QUESTION_START.test(said) || CHANGE_START.test(said))) {
    return shop("follow-up in the shop chat");
  }
  return openclaw("not sure");
}
