// "Ask before sending" as a rule of the code, not only of the prompt. A text
// goes out only if exactly that text was shown first, and the last thing Doug
// himself said, after that, was a yes. Doug's words come from the bridge, so
// nothing EDITH reads or decides on her own counts as his answer.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const GOOD_FOR_MS = 5 * 60000;
const YES = /\b(yes|yeah|yep|yup|sure|ok|okay|correct|send|go ahead|go for it|do it|sounds good|perfect|please do)\b/i;
const NO = /\b(no|nope|don'?t|do not|not|wait|stop|hold on|hold off|cancel|never ?mind|change|instead|actually)\b/i;

const file = (config, name) => join(config.home, name);
const read = (config, name) => { try { return JSON.parse(readFileSync(file(config, name), "utf8")); } catch { return null; } };
const write = (config, name, value) => {
  mkdirSync(config.home, { recursive: true });
  writeFileSync(file(config, name), JSON.stringify(value), { mode: 0o600 });
};

export const isYes = (said) => YES.test(said) && !NO.test(said.replace(/\bno problem\b/gi, ""));

// `to`: where the words went ("shop" when the bridge sent them straight to the
// shop). A yes said to the shop answered the shop, never a text waiting here.
export function heardDoug(config, text, now = Date.now(), to = "") { write(config, "last-said.json", { text, at: now, ...(to ? { to } : {}) }); }

export function propose(config, what, now = Date.now()) { write(config, "pending-text.json", { what, at: now }); }

/** Throws unless Doug said yes to exactly this. Each yes works once. */
export function requireYes(config, what, now = Date.now()) {
  const pending = read(config, "pending-text.json");
  if (!pending || JSON.stringify(pending.what) !== JSON.stringify(what) || now - pending.at > GOOD_FOR_MS) {
    throw new Error("NOT SENT. This exact text wasn't shown to Doug in the last 5 minutes. Run it without --yes, read it to him and ask");
  }
  const said = read(config, "last-said.json");
  if (!said || said.at <= pending.at || !isYes(said.text) || said.to === "shop") {
    throw new Error("NOT SENT. Doug hasn't said yes since he was shown it. Ask him: \"Send it?\"");
  }
  rmSync(file(config, "pending-text.json"), { force: true });
}
