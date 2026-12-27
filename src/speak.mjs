// Text to speech on the Mac itself (macOS `say`), for the glasses app to play
// on the iPhone, so EDITH's answers come out of the AirPod paired to it.
// Used when the phone's own voice (speechSynthesis in the Even app's web view)
// is missing or silent. Nothing leaves the house: the words go to `say` in a
// temporary file, the sound comes back as AAC, and both files are deleted.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const MAX_SPEAK_CHARS = 1200;

// What reads badly out loud: list bullets, symbols, links.
export function speakable(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/^[\s>*•\-–]+/gm, "")
    .replace(/[*_#`|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEAK_CHARS);
}

export async function speak(config, text, runFn = run) {
  const words = speakable(text);
  if (!words) return "";
  const { bin = "/usr/bin/say", voice = "", rate = 0, timeoutMs = 15000 } = config.speak || {};
  const dir = await mkdtemp(join(tmpdir(), "edith-say-"));
  try {
    const textFile = join(dir, "say.txt");
    const out = join(dir, "say.m4a");
    await writeFile(textFile, words, { mode: 0o600 });
    // -f reads the words from the file, so nothing in them can pass as an option.
    const args = ["-f", textFile, "-o", out, "--file-format=m4af", "--data-format=aac"];
    if (voice) args.push("-v", voice);
    if (rate) args.push("-r", String(rate));
    await runFn(bin, args, { timeout: timeoutMs });
    return (await readFile(out)).toString("base64");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
