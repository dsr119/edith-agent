#!/usr/bin/env node
// Where the seconds of a spoken turn go: median and p90 of each step, from the
// timing / stt / route lines in ~/.edith/bridge.log (numbers only, no words).
//
//   node tools/timing.mjs [path/to/bridge.log] [--last 200]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function readLines(text) {
  const rows = { timing: [], stt: [], route: [] };
  for (const line of String(text).split("\n")) {
    const m = /^(timing|stt|route) (\{.*\})\s*$/.exec(line);
    if (!m) continue;
    try { rows[m[1]].push(JSON.parse(m[2])); } catch { /* skip a broken line */ }
  }
  return rows;
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];

export function summary(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? { n: v.length, median: pct(v, 0.5), p90: pct(v, 0.9) } : null;
}

export function report(rows, last = 0) {
  const pick = (list) => (last ? list.slice(-last) : list);
  const out = [];
  const line = (label, values) => {
    const s = summary(values);
    if (s) out.push(`${label.padEnd(26)} median ${String(s.median).padStart(6)} ms   p90 ${String(s.p90).padStart(6)} ms   (${s.n})`);
  };
  const timing = pick(rows.timing);
  for (const step of ["held", "listen", "confirm", "ask", "speakStart", "total"]) line(`glasses: ${step}`, timing.map((t) => t[step]));
  const stt = pick(rows.stt);
  for (const via of ["server", "cli"]) line(`hearing (${via})`, stt.filter((t) => t.via === via).map((t) => t.stt_ms));
  const route = pick(rows.route);
  for (const to of [...new Set(route.map((r) => r.route))]) line(`answer via ${to}`, route.filter((r) => r.route === to).map((r) => r.ms));
  return out.length ? out.join("\n") : "No timing lines yet. Use the glasses app a few times, then try again.";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--last");
  const last = i >= 0 ? Number(args.splice(i, 2)[1]) || 0 : 0;
  const path = args[0] || join(process.env.EDITH_HOME || join(homedir(), ".edith"), "bridge.log");
  console.log(report(readLines(readFileSync(path, "utf8")), last));
}
