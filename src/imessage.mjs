// Texting from the Mac mini through Messages (Doug's Apple ID signed in on
// the Mac). Two steps, always: `edith text "Mike" "running late"` only looks
// up who it would go to and shows the exact message; nothing is sent until
// the same command runs again with --yes, after Doug said yes out loud.
// AppleScript gets the name and words as arguments, never pasted into code.
import { execFile } from "node:child_process";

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
    set svc to 1st account whose service type = iMessage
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

export async function text(who, message, { yes = false, run = osascript } = {}) {
  const msg = String(message || "").trim();
  if (!msg) throw new Error("What should the text say?");
  const r = await findRecipient(who, run);
  if (r.question) return r.question;
  const preview = `To ${r.name}${r.name === r.number ? "" : ` (${r.number})`}: "${msg}"`;
  if (!yes) return `NOT SENT. Read this to Doug and ask for a yes: ${preview}`;
  await run(SEND, [r.number, msg]);
  return `Sent. ${preview}`;
}
