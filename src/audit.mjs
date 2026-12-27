// The audit log: one row per thing EDITH hears, does or answers, so Doug can
// hand a day's log to Claude and say "fix this". Logging never breaks the
// real work: if D1 is down or not set up, the row goes to a local file
// (~/.edith/audit-fallback.jsonl) instead.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { d1Ready } from "./config.mjs";
import { query } from "./d1.mjs";

const MAX_FIELD = 4000;

const clip = (v) => {
  if (v === undefined || v === null) return null;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}…[cut ${s.length - MAX_FIELD} chars]` : s;
};

export const newRequestId = () => randomUUID().slice(0, 8);

function toRow(entry, ts = new Date().toISOString()) {
  return {
    ts,
    request_id: entry.requestId || null,
    source: entry.source || "cli",
    kind: entry.kind || "tool",
    agent: entry.agent || "openclaw",
    name: entry.name || null,
    input: clip(entry.input),
    output: clip(entry.output),
    ms: Number.isFinite(entry.ms) ? Math.round(entry.ms) : null,
    ok: entry.ok === false ? 0 : 1,
    error: clip(entry.error),
  };
}

// D1 first, the fallback file if D1 fails or (with withinMs) takes too long.
async function store(config, row, fetchFn, withinMs = 0) {
  if (d1Ready(config)) {
    try {
      const write = query(config,
        "INSERT INTO audit_log (ts, request_id, source, kind, agent, name, input, output, ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [row.ts, row.request_id, row.source, row.kind, row.agent, row.name, row.input, row.output, row.ms, row.ok, row.error],
        withinMs ? (url, init = {}) => fetchFn(url, { ...init, signal: AbortSignal.timeout(withinMs) }) : fetchFn);
      let timer;
      const late = withinMs ? new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${withinMs / 1000} s`)), withinMs); }) : null;
      await (late ? Promise.race([write, late]).finally(() => clearTimeout(timer)) : write);
      return { stored: "d1" };
    } catch (err) {
      row.error = clip([row.error, `audit to D1 failed: ${err.message}`].filter(Boolean).join("; "));
    }
  }
  try {
    mkdirSync(config.home, { recursive: true });
    appendFileSync(join(config.home, "audit-fallback.jsonl"), `${JSON.stringify(row)}\n`);
    return { stored: "file" };
  } catch {
    return { stored: "nowhere" };
  }
}

// entry: { requestId, source, kind, agent, name, input, output, ms, ok, error }
export async function audit(config, entry, fetchFn = fetch) {
  return store(config, toRow(entry), fetchFn);
}

// The bridge doesn't wait for the log (D1 is ~0.4 s away): rows are stamped
// now and written one after another, in order, in the background. A write
// that hangs gives up after 8 s and goes to the fallback file.
const LATER_MS = 8000;
let queue = Promise.resolve();
let waiting = 0;
export function auditLater(config, entry, fetchFn = fetch, withinMs = LATER_MS) {
  const row = toRow(entry);
  waiting++;
  queue = queue.then(() => store(config, row, fetchFn, withinMs)).catch(() => {}).finally(() => { waiting--; });
  return undefined;
}

/** Resolves once every auditLater row has been written. */
export function auditIdle() {
  const now = queue;
  return now.then(() => (waiting > 0 ? auditIdle() : undefined));
}

export async function recent(config, { limit = 20, since, errorsOnly = false } = {}, fetchFn = fetch) {
  const where = [];
  const params = [];
  if (since) { where.push("ts >= ?"); params.push(since); }
  if (errorsOnly) where.push("ok = 0");
  params.push(Math.min(Math.max(Number(limit) || 20, 1), 500));
  const sql = `SELECT ts, request_id, source, kind, agent, name, input, output, ms, ok, error FROM audit_log${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
  return (await query(config, sql, params, fetchFn)).rows;
}
