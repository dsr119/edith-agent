#!/usr/bin/env node
// Talk to EDITH from the Mac's own mic, the way the glasses app's
// hold-to-talk does: the browser records you, the bridge turns it into words
// (whisper.cpp) and OpenClaw answers.
//
//   npm run mic-test        then open http://127.0.0.1:8791 (it opens itself)
//
// The page only talks to this little server on the Mac; this server adds the
// glasses token, so the token never reaches the browser.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";

export const bridgeUrl = (config) =>
  `http://${["0.0.0.0", "::", ""].includes(config.bridge.host) ? "127.0.0.1" : config.bridge.host}:${config.bridge.port}`;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>EDITH mic test</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font:18px -apple-system,system-ui,sans-serif;background:#000;color:#3f6;max-width:640px;margin:40px auto;padding:0 16px}
 button{font:inherit;font-size:22px;width:100%;padding:28px;border:2px solid #3f6;background:#031;color:#3f6;border-radius:14px;cursor:pointer;user-select:none;-webkit-user-select:none}
 button.on{background:#3f6;color:#000} button:disabled{opacity:.5}
 label{display:block;margin:16px 0;color:#9c9} #log div{margin:14px 0;line-height:1.4} .you{color:#fff} .err{color:#f66} small{color:#696}
</style></head><body>
<h2>EDITH mic test</h2>
<button id="talk">Hold to talk (or hold the space bar)</button>
<label>House: <select id="loc"><option>Valley</option><option>South Side</option></select>
 &nbsp; <input type="checkbox" id="hearOnly"> only show what it heard (don't ask EDITH)</label>
<div id="log"></div>
<script>
const btn = document.getElementById("talk"), log = document.getElementById("log");
let ctx, src, node, stream, chunks = [], recording = false, busy = false;
function line(cls, text) { const d = document.createElement("div"); d.className = cls; d.textContent = text; log.prepend(d); return d; }
async function start() {
  if (recording || busy) return;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) { line("err", "No mic: " + e.message + " (allow the microphone for this page)"); return; }
  // The mic's own rate (Safari and Firefox won't always record at 16 kHz); converted below.
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  src = ctx.createMediaStreamSource(stream);
  node = ctx.createScriptProcessor(4096, 1, 1);
  chunks = [];
  node.onaudioprocess = (e) => { if (recording) chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  src.connect(node); node.connect(ctx.destination);
  recording = true; btn.classList.add("on"); btn.textContent = "Listening… let go when you're done";
}
async function stop() {
  if (!recording) return;
  recording = false; btn.classList.remove("on");
  src.disconnect(); node.disconnect(); stream.getTracks().forEach((t) => t.stop()); await ctx.close();
  const rate = ctx.sampleRate, all = new Float32Array(chunks.reduce((a, c) => a + c.length, 0));
  let k = 0; for (const c of chunks) { all.set(c, k); k += c.length; }
  // Down to 16 kHz, averaging each stretch so it doesn't alias.
  const step = rate / 16000, n = Math.floor(all.length / step), pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * step), to = Math.max(from + 1, Math.floor((i + 1) * step));
    let sum = 0; for (let j = from; j < to; j++) sum += all[j];
    pcm[i] = Math.max(-1, Math.min(1, sum / (to - from))) * 32767;
  }
  const bytes = new Uint8Array(pcm.buffer); let bin = "";
  for (let j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
  busy = true; btn.disabled = true; btn.textContent = "Working…";
  try {
    let t = performance.now();
    const heard = await post("/listen", { audio: btoa(bin) });
    const s1 = ((performance.now() - t) / 1000).toFixed(1);
    if (!heard.heard) { line("err", "Heard nothing (" + (n / 16000).toFixed(1) + " s recorded). Try again, a bit louder."); return; }
    line("you", "You: " + heard.heard + "  ");
    log.firstChild.append(Object.assign(document.createElement("small"), { textContent: "heard in " + s1 + " s" }));
    if (document.getElementById("hearOnly").checked) return;
    t = performance.now();
    const r = await post("/ask", { text: heard.heard, location: document.getElementById("loc").value });
    line("", "EDITH: " + r.say + "  ");
    log.firstChild.append(Object.assign(document.createElement("small"), { textContent: "answered in " + ((performance.now() - t) / 1000).toFixed(1) + " s" + (r.done ? "" : " · waiting for your answer, hold to talk") }));
  } catch (e) { line("err", e.message); }
  finally { busy = false; btn.disabled = false; btn.textContent = "Hold to talk (or hold the space bar)"; }
}
async function post(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error?.message || out.error || "Bridge said " + res.status);
  return out;
}
btn.addEventListener("pointerdown", start);
addEventListener("pointerup", stop);
addEventListener("keydown", (e) => { if (e.code === "Space" && !e.repeat) { e.preventDefault(); start(); } });
addEventListener("keyup", (e) => { if (e.code === "Space") { e.preventDefault(); stop(); } });
</script></body></html>`;

const ownPage = ({ headers }) =>
  /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(headers.host || "") && headers.origin === `http://${headers.host}`;

export function createMicTest(config = loadConfig(), fetchFn = fetch) {
  const bridge = bridgeUrl(config);
  return createServer(async (req, res) => {
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) return send(200, PAGE, "text/html; charset=utf-8");
    const path = { "/listen": "/app/listen", "/ask": "/app/ask" }[req.url];
    if (req.method !== "POST" || !path) return send(404, { error: "Not here" });
    // Any website open in a browser here can post to 127.0.0.1, and EDITH acts
    // for real: only this page itself may ask.
    if (!ownPage(req)) return send(403, { error: "Only the mic test page can use this" });
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) return send(413, { error: "Too long: keep it under a minute" }); }
    try {
      const r = await fetchFn(bridge + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.bridge.glassesToken}`, "Content-Type": "application/json" },
        body: raw,
        signal: AbortSignal.timeout(60000),
      });
      return send(r.status, await r.text());
    } catch (err) {
      return send(502, { error: `Can't reach the EDITH bridge at ${bridge}: ${err.message}` });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8791;
  // localhost only: the browser allows the mic there, and other devices can't reach it.
  createMicTest().listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`EDITH mic test: ${url}  (Ctrl-C to stop)`);
    if (process.platform === "darwin") execFile("open", [url], () => {});
  });
}
