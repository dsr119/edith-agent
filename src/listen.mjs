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
const HINT = "EDITH, Perfexxxxion Pro Shop, South Side, Valley, spec sheet, work order, thumb slug, layout, resurface, plug and redrill, Storm, Roto Grip, Hammer, Brunswick, Motiv.";

export function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Whisper marks silence and noise as [BLANK_AUDIO], (wind blowing), *music*: none of it is speech. */
export function cleanHeard(out) {
  return String(out || "").replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪/g, " ").replace(/\s+/g, " ").trim();
}

export async function transcribe(config, pcm, runFn = run) {
  const { bin, model, timeoutMs } = config.whisper;
  if (!model) throw new Error("Speech isn't set up on the Mac yet (whisper.model)");
  const dir = await mkdtemp(join(tmpdir(), "edith-heard-"));
  try {
    const file = join(dir, "heard.wav");
    await writeFile(file, wav(pcm), { mode: 0o600 });
    const { stdout } = await runFn(bin, ["-m", model, "-f", file, "-l", "en", "-nt", "-np", "--prompt", HINT], { timeout: timeoutMs });
    return cleanHeard(stdout);
  } catch (err) {
    throw new Error(err.killed ? "Speech took too long" : `Speech failed: ${String(err.message).split("\n")[0]}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
