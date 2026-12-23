// Speech to text on the Mac itself (whisper.cpp): free, and the audio never
// leaves the house. The recording only exists as a temporary file while
// whisper reads it.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const RATE = 16000;

// Words it would otherwise mishear.
const HINT = "EDITH, Perfexxxxion Pro Shop, South Side, Valley, spec sheet, work order, thumb slug, layout, resurface, plug and redrill, a $35 drilling, a $10 pair of grips, Jopo sleeve, 15 pound, Storm Phaze, Storm Ion Pro Pearl, Ion Max Pearl, Roto Grip, Hammer, Brunswick, Motiv.";

export function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Below this (a 20 ms stretch's RMS, out of 32767) it's a quiet room, not a
// voice. Whisper given silence invents words ("Subs by www...", "Thank you."),
// so it never sees any.
const SPEECH_RMS = 200;
export function hasSpeech(pcm) {
  const frame = RATE / 50;
  for (let i = 0; i + 1 < pcm.length; i += frame * 2) {
    let sum = 0, n = 0;
    for (let j = i; j + 1 < Math.min(pcm.length, i + frame * 2); j += 2, n++) sum += pcm.readInt16LE(j) ** 2;
    if (n && Math.sqrt(sum / n) > SPEECH_RMS) return true;
  }
  return false;
}

// What Whisper says when it hears noise but no one talking: film subtitle credits.
const INVENTED = /^(subs?(titles)?( by| created by)?\b.*|.*www\.\S+.*|thanks? (you )?for watching[.!]*|thank you[.!]*|you|[.\s]*)$/i;

/**
 * Whisper marks silence and noise as [BLANK_AUDIO], (wind blowing), *music*: none of it is speech.
 * And it writes "15 pound" as £15, which in a bowling shop is a ball's weight, never money.
 */
export function cleanHeard(out) {
  const heard = String(out || "").replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪/g, " ")
    .replace(/£\s?(\d+(?:\.\d+)?)(?:[\s-]?pounds?\b)?/gi, "$1 pound").replace(/\s+/g, " ").trim();
  return INVENTED.test(heard) ? "" : heard;
}

export async function transcribe(config, pcm, runFn = run) {
  const { bin, model, timeoutMs } = config.whisper;
  if (!model) throw new Error("Speech isn't set up on the Mac yet (whisper.model)");
  if (!hasSpeech(pcm)) return "";
  const dir = await mkdtemp(join(tmpdir(), "edith-heard-"));
  try {
    const file = join(dir, "heard.wav");
    await writeFile(file, wav(pcm), { mode: 0o600 });
    const { stdout } = await runFn(bin, ["-m", model, "-f", file, "-l", "en", "-nt", "-np", "-sns", "--prompt", HINT], { timeout: timeoutMs });
    return cleanHeard(stdout);
  } catch (err) {
    throw new Error(err.killed ? "Speech took too long" : `Speech failed: ${String(err.message).split("\n")[0]}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
