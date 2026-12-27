#!/usr/bin/env node
// The one command OpenClaw's skills run. Every call is written to the audit
// log, with what went in, what came out, how long it took and any error.
//
//   edith shop "book Mike Tuesday at 3" [--location "South Side"] [--new] [--session main]
//   edith todo list [--tag shop] [--important] [--project "Proshop Website"] [--all]
//   edith todo add "Order more thumb tape" [--due 2026-12-22] [--tag shop,iu19] [--important] [--project ...] [--notes ...]
//   edith todo done 12 | undo 12 | delete 12
//   edith todo edit 12 [--title ...] [--due ...] [--tag ...] [--important | --not-important] [--project ...] [--notes ...]
//   edith project list [--status doing] [--all]
//   edith project add "SSD swap" [--status todo] [--due ...]
//   edith project move "SSD swap" doing
//   edith notify "Mike's ball is drilled" [--title "Shop"] [--priority high]
//   edith spec "Joe Sutton"            (a bowler's current spec sheet, read-only)
//   edith show hub | todos | dash | appts | tickets | work | spec "Joe Sutton"   (switch the open EDITH glasses app)
//   edith briefing [--no-send]          (today at both shops + to-dos; sends it to the phone)
//   edith text "Mike" "Your ball is ready" [--yes]   (without --yes: shows who and what, sends nothing)
//   edith shop - <<'SAID'               (any words given as "-" are read from stdin, so the
//   $35 drill                           shell can't touch $ or quotes in them)
//   SAID
//   edith texts | texts with "Mike" [--about "what time tonight?"] | texts check      (unread texts, one person's, and the timer's look)
//   edith mail [--hours 24] [--all]     (new email in every account, sorted; read-only)
//   edith mail read 12 | check | accounts | add <address> [--host ...] | remove <address> | key
//   edith place [list] | add "Main building" [--alias "IU,the office"] [--radius 150] [--here] | here "Main building"
//   edith place edit "Main building" [--title ...] [--alias ...] [--radius ...] | delete "Main building"
//   edith when [list] | recent | pause 3 | resume 3 | delete 3 | try 3 | send-tickets
//   edith when arrive|leave "<place>" remind "<words>" | tickets | todos [--tag iu19] | briefing
//              [--once | --every] [--days mon-fri] [--between 08:00-17:00]
//   edith work connect <address> [--host ...] | status | today | disconnect
//                                       (IU19 helpdesk tickets from their own mailbox; only typed
//                                       by a person in Terminal, never by EDITH's agent, and
//                                       what it prints is never audited)
//   edith log [--limit 20] [--errors] [--since 2026-12-20]
//   edith check
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { loadConfig, d1Ready } from "../src/config.mjs";
import { audit, recent } from "../src/audit.mjs";
import { askShop } from "../src/shop.mjs";
import { addProject, addTodo, listProjects, listTodos, moveProject, removeTodo, speakProjects, speakTodos, updateTodo } from "../src/todo.mjs";
import { notify } from "../src/notify.mjs";
import { query } from "../src/d1.mjs";
import { lookupSpec } from "../src/spec.mjs";
import { sendBriefing } from "../src/briefing.mjs";
import { text as sendText } from "../src/imessage.mjs";
import { setScreen } from "../src/screen.mjs";
import { addAccount, checkMail, hostFor, readMail, recentMail, removeAccount, setKey, speakMail } from "../src/mail.mjs";
import { checkTexts, textsWith, unreadTexts } from "../src/texts.mjs";
import { addPlace, editPlace, readState, removePlace, savePlaceHere, speakPlaces } from "../src/places.mjs";
import { addRule, removeRule, sendTicketsNow, setPaused, speakRecent, speakRules, tryRule } from "../src/reminders.mjs";
import { connect as workConnect, disconnect as workDisconnect, nyDate, status as workStatus, ticketSummary, workDay } from "../src/work.mjs";

const OPTIONS = {
  location: { type: "string" },
  about: { type: "string" },
  session: { type: "string" },
  new: { type: "boolean" },
  tag: { type: "string" },
  important: { type: "boolean" },
  "not-important": { type: "boolean" },
  project: { type: "string" },
  status: { type: "string" },
  time: { type: "string" },
  all: { type: "boolean" },
  due: { type: "string" },
  notes: { type: "string" },
  priority: { type: "string" },
  title: { type: "string" },
  limit: { type: "string" },
  errors: { type: "boolean" },
  since: { type: "string" },
  "no-send": { type: "boolean" },
  yes: { type: "boolean" },
  host: { type: "string" },
  hours: { type: "string" },
  once: { type: "boolean" },
  every: { type: "boolean" },
  days: { type: "string" },
  between: { type: "string" },
  alias: { type: "string" },
  radius: { type: "string" },
  here: { type: "boolean" },
};

const readStdin = () => readFileSync(0, "utf8");

// Inside double quotes the shell turns "$35 drill, $5 grips" into " drill,  grips"
// and the price is gone without an error. These gaps are what that leaves behind.
const SHELL_ATE_IT = /^\s+\S|\S\s{2,}\S|\s[.,](\s|$)/;

const hasTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export async function run(argv, { config = loadConfig(), fetchFn = fetch, out = console.log, stdin = readStdin, tty = hasTerminal(), env = process.env,
  workDeps = {}, askPassword = askHidden } = {}) {
  if (argv[0] === "work") return runWork(argv.slice(1), { config, fetchFn, out, tty, env, workDeps, askPassword });
  const { values: o, positionals: typed } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const p = typed.map((a) => (a === "-" ? stdin().trim() : a));
  const [cmd, sub, ...rest] = p;
  const name = [cmd, ["todo", "project", "mail", "place", "when"].includes(cmd) ? sub : null].filter(Boolean).join(" ");
  const started = Date.now();
  const input = { args: p.slice(1), options: o };
  let output;
  try {
    if (typed.some((a) => a !== "-" && SHELL_ATE_IT.test(a))) {
      throw new Error("Some words went missing on the way in (probably a $ amount). Nothing was done. Run it again with - and the words on stdin: <<'SAID'");
    }
    output = await dispatch(cmd, sub, rest, o, config, fetchFn);
    if (output === null) return 0; // a timer run with nothing to say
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

// Work Tickets from Terminal. Ticket text was promised to IU19 never to reach an
// outside AI, so these refuse to run for EDITH's own agent (OpenClaw sets
// EDITH_REQUEST_ID, and has no terminal), and the audit gets the command and
// whether it worked, never what it printed.
async function runWork(args, { config, fetchFn, out, tty, env, workDeps, askPassword }) {
  const hostAt = args.indexOf("--host");
  const host = hostAt >= 0 ? args[hostAt + 1] : undefined;
  const [sub, ...rest] = hostAt >= 0 ? [...args.slice(0, hostAt), ...args.slice(hostAt + 2)] : args;
  const name = `work ${["connect", "status", "today", "disconnect"].includes(sub) ? sub : "?"}`;
  const started = Date.now();
  const log = (ok) => audit(config, { source: "cli", kind: "tool", agent: "person", name, input: null, output: null, ok,
    error: ok ? null : "failed", ms: Date.now() - started }, fetchFn).catch(() => {});
  if (!tty || env.EDITH_REQUEST_ID) {
    out("Error: edith work only runs when typed in Terminal on the Mac by a person, not by EDITH.");
    await log(false);
    return 1;
  }
  try {
    switch (sub) {
      case "connect": {
        if (rest.length !== 1 || (hostAt >= 0 && !host)) throw new Error("Usage: edith work connect <address> [--host <IMAP server>]");
        const password = await askPassword(`App password for ${rest[0]}: `);
        out(await workConnect(config, { address: rest[0], host, password }, { hostFor, ...workDeps }));
        break;
      }
      case "status":
        out(await workStatus(config, workDeps));
        break;
      case "today":
        out(ticketSummary((await workDay(config, nyDate(), new Date(), workDeps)).tickets, "today").text.trim());
        break;
      case "disconnect":
        out(workDisconnect(config));
        break;
      default:
        throw new Error("Try: edith work connect <address> [--host ...], status, today, disconnect");
    }
    await log(true);
    return 0;
  } catch (err) {
    out(`Error: ${err.work || /^(Usage|Try): /.test(err.message) ? err.message : "something went wrong"}`);
    await log(false);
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
    case "texts":
      if (sub === undefined) return unreadTexts(config);
      if (sub === "check") return checkTexts(config, { fetchFn });
      if (sub === "with") return textsWith(config, rest.join(" "), { about: o.about });
      throw new Error(`Unknown texts command "${sub}". Try: texts, texts with <name>, texts check`);
    case "text":
      return sendText(config, sub, rest.join(" "), { yes: o.yes });
    case "mail":
      return mail(sub, rest, o, config, fetchFn);
    case "briefing":
      return sendBriefing(config, { send: !o["no-send"], fetchFn });
    case "show":
      return setScreen(config, sub, rest.join(" ") || null);
    case "spec":
      return lookupSpec(config, [sub, ...rest].filter(Boolean).join(" "), fetchFn);
    case "todo":
      return todo(sub, rest, o, config, fetchFn);
    case "place":
      return place(sub, rest, o, config);
    case "when":
      return when(sub, rest, o, config, fetchFn);
    case "project":
      return project(sub, rest, o, config, fetchFn);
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
      return "Commands: shop, spec, show, briefing, mail, text, texts, todo, project, place, when, notify, log, check (and, in Terminal only, work). See the top of bin/edith.mjs.";
    default:
      throw new Error(`Unknown command "${cmd}". Try: shop, spec, show, briefing, mail, text, texts, todo, project, place, when, notify, log, check`);
  }
}

async function todo(sub, rest, o, config, fetchFn) {
  const id = rest[0];
  const said = (t) => `#${t.id}: ${t.title}${t.due ? ` (due ${t.due})` : ""}`;
  switch (sub) {
    case "list":
    case undefined:
      return speakTodos(await listTodos(config, { tag: o.tag, important: o.important, project: o.project, includeDone: o.all, limit: o.limit }, fetchFn));
    case "add": {
      const t = await addTodo(config, { title: rest.join(" "), due: o.due, tags: o.tag, important: o.important, project: o.project, notes: o.notes, time: o.time }, fetchFn);
      return `Added ${said(t)}${t.project ? ` to ${t.project}` : ""}`;
    }
    case "done":
      return `Done: ${said(await updateTodo(config, id, { done: true }, fetchFn))}`;
    case "undo":
      return `Back on the list: ${said(await updateTodo(config, id, { done: false }, fetchFn))}`;
    case "edit": {
      const important = o.important ? true : o["not-important"] ? false : undefined;
      const t = await updateTodo(config, id, { title: o.title, due: o.due, tags: o.tag, important, project: o.project, notes: o.notes, time: o.time }, fetchFn);
      return `Updated ${said(t)}`;
    }
    case "delete":
      return `Deleted #${(await removeTodo(config, id, fetchFn)).id}`;
    default:
      throw new Error(`Unknown todo command "${sub}". Try: list, add, done, undo, edit, delete`);
  }
}

// Places print names only: what's printed here also goes to the audit log, so never a spot or a link.
async function place(sub, rest, o, config) {
  const name = rest.join(" ");
  switch (sub) {
    case "list":
    case undefined:
      return speakPlaces(readState(config));
    case "add":
      if (o.here) return savePlaceHere(config, { name, radius: o.radius });
      return addPlace(config, { name, aliases: o.alias, radius: o.radius });
    case "here":
      return savePlaceHere(config, { name, radius: o.radius });
    case "edit":
      return editPlace(config, name, { title: o.title, aliases: o.alias, radius: o.radius });
    case "delete":
      return removePlace(config, name);
    default:
      throw new Error(`Unknown place command "${sub}". Try: list, add, here, edit, delete`);
  }
}

async function when(sub, rest, o, config, fetchFn) {
  switch (sub) {
    case "list":
    case undefined:
      return speakRules(readState(config));
    case "recent":
      return speakRecent(config);
    case "pause":
    case "resume":
      return setPaused(config, rest[0], sub === "pause");
    case "delete":
      return removeRule(config, rest[0]);
    case "send-tickets":
      return sendTicketsNow(config, { fetchFn });
    case "try":
      return tryRule(config, rest[0], { fetchFn });
    case "arrive":
    case "leave": {
      const [where, kind, ...words] = rest;
      if (!where || !kind) throw new Error(`Say: edith when ${sub} "<place>" remind "<words>" | tickets | todos | briefing`);
      if (o.once && o.every) throw new Error("Either --once or --every, not both");
      const once = o.once ? true : o.every ? false : undefined;
      return addRule(config, { event: sub, place: where, action: { kind, text: words.join(" "), tag: o.tag }, once, days: o.days, between: o.between });
    }
    default:
      throw new Error(`Unknown when command "${sub}". Try: list, arrive, leave, recent, pause, resume, delete, try, send-tickets`);
  }
}

async function mail(sub, rest, o, config, fetchFn) {
  switch (sub) {
    case undefined: {
      const r = await checkMail(config, { fetchFn });
      const hours = Number(o.hours) || 24;
      const said = speakMail(recentMail(config, { hours, all: o.all }), { hours });
      return r?.problems.length ? `${said}\nCouldn't check: ${r.problems.join("; ")}` : said;
    }
    case "check": {
      const r = await checkMail(config, { fetchFn });
      if (!r || (!r.added.length && !r.problems.length)) return null;
      return [...r.added.map((i) => `#${i.n} ${i.level} ${i.from}: ${i.summary}`), ...r.problems.map((p) => `PROBLEM ${p}`)].join("\n");
    }
    case "read":
      return readMail(config, rest[0]);
    case "accounts":
      return config.mail.accounts.map((a) => a.user).join("\n") || "No email accounts yet.";
    case "add":
      return addAccount(config, rest[0], { host: o.host, password: await askHidden(`App password for ${rest[0]}: `) });
    case "key":
      return setKey(config, await askHidden("Anthropic API key: "));
    case "remove":
      return removeAccount(config, rest[0]);
    default:
      throw new Error(`Unknown mail command "${sub}". Try: mail, mail read, mail check, mail accounts, mail add, mail remove, mail key`);
  }
}

// Typed or pasted in Terminal, never shown and never on the command line,
// where it would end up in the shell's history and the audit log.
async function askHidden(question) {
  if (!process.stdin.isTTY) throw new Error("Run this in Terminal on the Mac, so the password can be typed there");
  const quiet = new Writable({ write: (_chunk, _enc, done) => done() });
  const rl = createInterface({ input: process.stdin, output: quiet, terminal: true });
  process.stdout.write(question);
  try { return (await rl.question("")).trim(); } finally { rl.close(); process.stdout.write("\n"); }
}

async function project(sub, rest, o, config, fetchFn) {
  switch (sub) {
    case "list":
    case undefined:
      return speakProjects(await listProjects(config, { status: o.status, includeDone: o.all }, fetchFn));
    case "add": {
      const p = await addProject(config, { title: rest.join(" "), status: o.status, due: o.due, tags: o.tag }, fetchFn);
      return `Added project #${p.id}: ${p.title} [${p.status}]`;
    }
    case "move": {
      const status = rest.at(-1);
      const p = await moveProject(config, rest.slice(0, -1).join(" "), status, fetchFn);
      return `Moved #${p.id} ${p.title} to ${p.status}`;
    }
    default:
      throw new Error(`Unknown project command "${sub}". Try: list, add, move`);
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
