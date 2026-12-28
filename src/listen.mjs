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

// The warm whisper-server (tools/com.edith.whisper.plist) keeps the model in
// memory; whisper-cli reloads it every time (0.8-3 s). The server is only ever
// one on this Mac: any other address is refused, so audio never leaves it.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export function loopbackUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return u.protocol === "http:" && LOOPBACK.has(u.hostname) ? u : null;
  } catch { return null; }
}

// After a failure other than "nothing listening", leave the server alone for a while.
const SKIP_MS = 30_000;
let skipServerUntil = 0;
export const resetWhisperServer = () => { skipServerUntil = 0; };

const refused = (err) => [err?.code, err?.cause?.code].includes("ECONNREFUSED");

async function viaServer(url, pcm, timeoutMs, fetchFn) {
  const form = new FormData();
  form.append("file", new Blob([wav(pcm)], { type: "audio/wav" }), "heard.wav");
  form.append("prompt", HINT);
  form.append("response_format", "text");
  form.append("language", "en");
  form.append("temperature", "0");
  const res = await fetchFn(new URL("/inference", url).href, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`whisper-server said ${res.status}`);
  return res.text();
}

/**
 * Words from 16 kHz mono PCM. The warm server first, whisper-cli when it
 * fails; both on this Mac. `info` (optional) gets { via: "server" | "cli", ms }.
 */
export async function transcribe(config, pcm, runFn = run, fetchFn = fetch, info = {}) {
  const { bin, model, timeoutMs, serverUrl, serverTimeoutMs = 5000 } = config.whisper;
  const server = serverUrl ? loopbackUrl(serverUrl) : null;
  if (serverUrl && !server) console.log(`whisper.serverUrl ${JSON.stringify(serverUrl)} isn't this Mac, so it isn't used`);
  if (!model && !server) throw new Error("Speech isn't set up on the Mac yet (whisper.model)");
  if (!hasSpeech(pcm)) return "";
  const started = Date.now();
  const budget = timeoutMs || 15000;
  if (server && Date.now() >= skipServerUntil) {
    try {
      const out = await viaServer(server, pcm, Math.min(serverTimeoutMs, budget), fetchFn);
      Object.assign(info, { via: "server", ms: Date.now() - started });
      return cleanHeard(out);   // empty text from a healthy server is an answer
    } catch (err) {
      if (!refused(err)) skipServerUntil = Date.now() + SKIP_MS;
      if (!model) throw new Error(`Speech failed: ${String(err.message).split("\n")[0]}`);
    }
  }
  const left = Math.max(1000, budget - (Date.now() - started));
  const dir = await mkdtemp(join(tmpdir(), "edith-heard-"));
  try {
    const file = join(dir, "heard.wav");
    await writeFile(file, wav(pcm), { mode: 0o600 });
    const { stdout } = await runFn(bin, ["-m", model, "-f", file, "-l", "en", "-nt", "-np", "-sns", "--prompt", HINT], { timeout: left });
    Object.assign(info, { via: "cli", ms: Date.now() - started });
    return cleanHeard(stdout);
  } catch (err) {
    throw new Error(err.killed ? "Speech took too long" : `Speech failed: ${String(err.message).split("\n")[0]}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
