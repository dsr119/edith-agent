// Texting from the Mac mini through Messages (Doug's Apple ID signed in on
// the Mac). Two steps, always: `edith text "Mike" "running late"` only looks
// up who it would go to and shows the exact message; nothing is sent until
// the same command runs again with --yes, after Doug said yes (consent.mjs
// checks that he did).
// AppleScript gets the name and words as arguments, never pasted into code.
import { execFile } from "node:child_process";
import { propose, requireYes } from "./consent.mjs";
import { lookUp } from "./texts.mjs";

export function osascript(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = execFile("osascript", ["-", ...args], { timeout: 30000 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout).trim()));
    child.stdin.end(script);
  });
}

// Contacts whose name contains the words: "Name<TAB>phone" lines, mobile first.
const FIND = `on run argv
  set q to item 1 of argv
  set out to {}
  tell application "Contacts"
    repeat with p in (every person whose name contains q)
      repeat with ph in (phones of p)
        set end of out to ((name of p) & tab & (value of ph) & tab & (label of ph))
      end repeat
    end repeat
  end tell
  set AppleScript's text item delimiters to linefeed
  return out as text
end run`;

const SEND = `on run argv
  set target to item 1 of argv
  set msg to item 2 of argv
  tell application "Messages"
    if item 3 of argv is "SMS" then
      set svc to 1st account whose service type = SMS
    else
      set svc to 1st account whose service type = iMessage
    end if
    send msg to participant target of svc
  end tell
  return "sent"
end run`;

export const looksLikeNumber = (s) => /^\+?[\d\s().-]{7,}$/.test(String(s).trim());
export const digits = (s) => String(s).replace(/[^\d+]/g, "");

/** Who "Mike" or "717-555-0100" is: { name, number } or a question. */
export async function findRecipient(who, run = osascript) {
  const q = String(who || "").trim();
  if (!q) throw new Error("Who should the text go to?");
  if (looksLikeNumber(q)) return { name: q, number: digits(q) };
  if (/^\S+@\S+\.\S+$/.test(q)) return { name: q, number: q };   // an Apple ID
  const rows = (await run(FIND, [q])).split("\n").filter(Boolean).map((l) => {
    const [name, number, label = ""] = l.split("\t");
    return { name, number: digits(number), label: label.replace(/[_$!<>]/g, "").toLowerCase() };
  });
  const people = [...new Set(rows.map((r) => r.name))];
  if (!people.length) return { question: `I can't find ${q} in Contacts. Give me a number instead?` };
  if (people.length > 1) return { question: `Which ${q}: ${people.slice(0, 5).join(", ")}?` };
  const nums = rows.filter((r) => r.name === people[0]);
  const best = nums.find((r) => /mobile|iphone|cell/.test(r.label)) || nums[0];
  return { name: best.name, number: best.number };
}

export async function text(config, who, message, { yes = false, run = osascript, now = Date.now() } = {}) {
  const msg = String(message || "").trim();
  if (!msg) throw new Error("What should the text say?");
  const r = await findRecipient(who, run);
  if (r.question) return r.question;
  const known = await lookUp(config, r.number);
  const name = looksLikeNumber(r.name) || r.name === r.number ? known.name || r.name : r.name;
  const preview = `To ${name}${name === r.number ? "" : ` (${r.number})`}: "${msg}"`;
  if (!yes) {
    propose(config, [r.number, msg], now);
    return `NOT SENT. Read this to Doug and ask for a yes: ${preview}`;
  }
  requireYes(config, [r.number, msg], now);
  // Someone without an iPhone was last reached by SMS (through Doug's phone), so use that again.
  await run(SEND, [r.number, msg, known.service && known.service !== "iMessage" ? "SMS" : "iMessage"]);
  return `Sent. ${preview}`;
}
