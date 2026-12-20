// The morning briefing: today at both shops, then the to-dos that matter
// today (overdue, due today, starred). launchd runs `edith briefing` at 7:30
// (tools/com.edith.briefing.plist); "Hey Even, brief me" runs it too.
import { askShop } from "./shop.mjs";
import { listTodos } from "./todo.mjs";
import { notify } from "./notify.mjs";

export const nyDate = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });

const names = (list) => list.map((t) => t.title).join(", ");

export function todoLines(todos, today) {
  const open = todos.filter((t) => !t.done);
  const overdue = open.filter((t) => t.due && t.due < today);
  const dueToday = open.filter((t) => t.due === today);
  const starred = open.filter((t) => t.important && !(t.due && t.due <= today));
  const out = [];
  if (overdue.length) out.push(`Overdue: ${names(overdue)}.`);
  if (dueToday.length) out.push(`Due today: ${names(dueToday)}.`);
  if (starred.length) out.push(`Starred: ${names(starred)}.`);
  if (!out.length) out.push(`Nothing due today; ${open.length} open to-do${open.length === 1 ? "" : "s"}.`);
  return out;
}

async function shopToday(config, location, fetchFn) {
  try {
    const r = await askShop(config, { text: "What appointments are on today? Just list them, don't change anything.", location, session: `briefing-${location}`, fresh: true }, fetchFn);
    return `${location}: ${r.say.trim()}`;
  } catch (err) {
    return `${location}: couldn't check (${err.message}).`;
  }
}

export async function buildBriefing(config, { now = new Date(), fetchFn = fetch } = {}) {
  const today = nyDate(now);
  const day = now.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric" });
  const [valley, south, todos] = await Promise.all([
    shopToday(config, "Valley", fetchFn),
    shopToday(config, "South Side", fetchFn),
    listTodos(config, { limit: 200 }, fetchFn).catch((err) => ({ error: err })),
  ]);
  const lines = [`Good morning. It's ${day}.`, valley, south];
  lines.push(...(todos.error ? [`To-dos: couldn't check (${todos.error.message}).`] : todoLines(todos, today)));
  return lines.join("\n");
}

export async function sendBriefing(config, { send = true, now, fetchFn = fetch } = {}) {
  const text = await buildBriefing(config, { now, fetchFn });
  if (send) await notify(config, { message: text, title: "EDITH morning briefing" }, fetchFn);
  return text;
}
