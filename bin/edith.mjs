#!/usr/bin/env node
// The one command OpenClaw's skills run. Every call is written to the audit
// log, with what went in, what came out, how long it took and any error.
//
//   edith shop "book Mike Tuesday at 3" [--location "South Side"] [--new] [--session main]
//   edith todo list [--list shop] [--all]
//   edith todo add "Order more thumb tape" [--due 2026-12-22] [--list shop] [--notes ...] [--priority 1]
//   edith todo done 12 | undo 12 | delete 12
//   edith todo edit 12 [--title ...] [--due ...] [--list ...] [--notes ...] [--priority ...]
//   edith notify "Mike's ball is drilled" [--title "Shop"] [--priority high]
//   edith log [--limit 20] [--errors] [--since 2026-12-20]
//   edith check
import { parseArgs } from "node:util";
import { loadConfig, d1Ready } from "../src/config.mjs";
import { audit, recent } from "../src/audit.mjs";
import { askShop } from "../src/shop.mjs";
import { addTodo, listTodos, removeTodo, speakTodos, updateTodo } from "../src/todo.mjs";
import { notify } from "../src/notify.mjs";
import { query } from "../src/d1.mjs";

const OPTIONS = {
  location: { type: "string" },
  session: { type: "string" },
  new: { type: "boolean" },
  list: { type: "string" },
  all: { type: "boolean" },
  due: { type: "string" },
  notes: { type: "string" },
  priority: { type: "string" },
  title: { type: "string" },
  limit: { type: "string" },
  errors: { type: "boolean" },
  since: { type: "string" },
};

export async function run(argv, { config = loadConfig(), fetchFn = fetch, out = console.log } = {}) {
  const { values: o, positionals: p } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [cmd, sub, ...rest] = p;
  const name = [cmd, cmd === "todo" ? sub : null].filter(Boolean).join(" ");
  const started = Date.now();
  const input = { args: p.slice(1), options: o };
  let output;
  try {
    output = await dispatch(cmd, sub, rest, o, config, fetchFn);
    out(output);
    if (cmd !== "log" && cmd !== "check" && cmd !== "help" && cmd) {
      await audit(config, { requestId: process.env.EDITH_REQUEST_ID, source: "openclaw", kind: "tool", name, input, output, ms: Date.now() - started }, fetchFn);
    }
    return 0;
  } catch (err) {
    out(`Error: ${err.message}`);
    await audit(config, { requestId: process.env.EDITH_REQUEST_ID, source: "openclaw", kind: "tool", name: name || "(none)", input, ok: false, error: err.message, ms: Date.now() - started }, fetchFn);
    return 1;
  }
}

async function dispatch(cmd, sub, rest, o, config, fetchFn) {
  switch (cmd) {
    case "shop": {
      const text = [sub, ...rest].filter(Boolean).join(" ");
      const r = await askShop(config, { text, session: o.session, location: o.location, fresh: o.new }, fetchFn);
      return r.done ? r.say : `${r.say}\n(EDITH is waiting for an answer: run edith shop again with Doug's reply.)`;
    }
    case "todo":
      return todo(sub, rest, o, config, fetchFn);
    case "notify":
      await notify(config, { message: [sub, ...rest].join(" "), title: o.title, priority: o.priority }, fetchFn);
      return "Sent.";
    case "log": {
      const rows = await recent(config, { limit: o.limit, since: o.since, errorsOnly: o.errors }, fetchFn);
      return rows.map((r) => `${r.ts} [${r.request_id || "-"}] ${r.kind} ${r.name || ""} ${r.ok ? "ok" : "FAILED"} ${r.ms ?? "?"}ms\n  in: ${r.input || ""}\n  out: ${r.output || ""}${r.error ? `\n  error: ${r.error}` : ""}`).join("\n") || "Log is empty.";
    }
    case "check":
      return check(config, fetchFn);
    case undefined:
    case "help":
      return "Commands: shop, todo, notify, log, check. See the top of bin/edith.mjs.";
    default:
      throw new Error(`Unknown command "${cmd}". Try: shop, todo, notify, log, check`);
  }
}

async function todo(sub, rest, o, config, fetchFn) {
  const id = rest[0];
  switch (sub) {
    case "list":
    case undefined:
      return speakTodos(await listTodos(config, { list: o.list, includeDone: o.all, limit: o.limit }, fetchFn));
    case "add": {
      const t = await addTodo(config, { title: rest.join(" "), due: o.due, list: o.list, notes: o.notes, priority: o.priority }, fetchFn);
      return `Added #${t.id}: ${t.title}${t.due ? ` (due ${t.due})` : ""}`;
    }
    case "done":
      return `Done: #${(await updateTodo(config, id, { done: true }, fetchFn)).id}`;
    case "undo":
      return `Back on the list: #${(await updateTodo(config, id, { done: false }, fetchFn)).id}`;
    case "edit": {
      const t = await updateTodo(config, id, { title: o.title, due: o.due, list: o.list, notes: o.notes, priority: o.priority }, fetchFn);
      return `Updated #${t.id}: ${t.title}${t.due ? ` (due ${t.due})` : ""}`;
    }
    case "delete":
      return `Deleted #${(await removeTodo(config, id, fetchFn)).id}`;
    default:
      throw new Error(`Unknown todo command "${sub}". Try: list, add, done, undo, edit, delete`);
  }
}

async function check(config, fetchFn) {
  const lines = [`Config: ${config.path}`];
  lines.push(`ProShop password: ${config.proshop.secret ? "set" : "MISSING"}`);
  lines.push(`ntfy topic: ${config.ntfy.topic ? "set" : "MISSING"}`);
  if (!d1Ready(config)) lines.push("D1: MISSING (accountId, databaseId, apiToken)");
  else {
    try {
      const { rows } = await query(config, "SELECT (SELECT COUNT(*) FROM todos) AS todos, (SELECT COUNT(*) FROM audit_log) AS log_rows", [], fetchFn);
      lines.push(`D1: ok (${rows[0].todos} to-dos, ${rows[0].log_rows} log rows)`);
    } catch (err) {
      lines.push(`D1: FAILED (${err.message})`);
    }
  }
  lines.push(`Bridge: glasses token ${config.bridge.glassesToken ? "set" : "MISSING"}, gateway token ${config.bridge.gatewayToken ? "set" : "MISSING"}`);
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/edith")) {
  process.exitCode = await run(process.argv.slice(2));
}
