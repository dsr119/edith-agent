#!/usr/bin/env node
// Sends exactly what the Even app sends when you say "Hey Even, ...", so the
// whole chain can be tested from a keyboard before the glasses are involved.
//
//   node tools/glasses-test.mjs "what's on today at the shop"
//   node tools/glasses-test.mjs --url http://100.x.y.z:8790/ --token <glasses token> "add milk to my list"
//
// Defaults: the bridge on this Mac and the token from ~/.edith/config.json.
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.mjs";
import { GLASSES_MAX } from "../src/display.mjs";
import { bridgeUrl } from "./mic-test.mjs";

const { values: o, positionals } = parseArgs({
  options: { url: { type: "string" }, token: { type: "string" }, agent: { type: "string" } },
  allowPositionals: true,
});
const config = loadConfig();
const url = o.url || `${bridgeUrl(config)}/`;
const token = o.token || config.bridge.glassesToken;
const text = positionals.join(" ") || "What time is it?";

const started = Date.now();
let res;
try {
  res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "Dart/3.8 (dart:io)",
      "x-openclaw-agent-id": o.agent || "main",
    },
    body: JSON.stringify({ model: "openclaw", messages: [{ role: "user", content: text }] }),
    signal: AbortSignal.timeout(30000),
  });
} catch (err) {
  console.log(`FAILED after ${((Date.now() - started) / 1000).toFixed(1)}s: ${err.message}`);
  console.log(err.name === "TimeoutError" ? "The glasses would have shown nothing (30 s limit)." : "Is the bridge running? (npm run bridge)");
  process.exit(1);
}
const secs = (Date.now() - started) / 1000;
const out = await res.json().catch(() => ({}));
const reply = out?.choices?.[0]?.message?.content ?? JSON.stringify(out);
console.log(`You said: ${text}`);
console.log(`HTTP ${res.status} in ${secs.toFixed(1)}s`);
console.log("--- glasses would show ---");
console.log(reply);
console.log("--------------------------");
const problems = [];
if (res.status !== 200) problems.push(`status ${res.status}`);
if (secs > 25) problems.push(`slow (${secs.toFixed(1)}s, limit ~30s)`);
if (String(reply).length > GLASSES_MAX) problems.push(`too long (${String(reply).length} chars)`);
if (/[*`]|\]\(|(^|\n)\s*#|\n\s*(-|\d+[.)])\s/.test(String(reply))) problems.push("contains markdown");
console.log(problems.length ? `PROBLEMS: ${problems.join(", ")}` : "OK: fits the glasses.");
process.exit(problems.length ? 1 : 0);
