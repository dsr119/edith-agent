// "Show me my to-dos": the agent can't open an app on the glasses (Even
// doesn't allow it), but when the EDITH glasses app is already open it asks
// the bridge every few seconds which screen EDITH wants, and switches.
// The wish lives in ~/.edith/screen.json and goes stale after a minute.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const SCREENS = ["hub", "todos", "dash", "appts", "tickets", "work", "spec"];
const FRESH_MS = 60_000;

const SAY = {
  hub: "home screen", work: "work tickets", todos: "to-do list", dash: "Pro Shop dashboard", appts: "appointments", tickets: "tickets", spec: "spec sheet",
};

const file = (config) => join(config.home, "screen.json");

export function setScreen(config, screen, arg = null, now = Date.now()) {
  const s = String(screen || "").toLowerCase().replace(/[^a-z]/g, "");
  const name = { todo: "todos", todolist: "todos", list: "todos", home: "hub", homescreen: "hub", proshop: "dash", shop: "dash", dashboard: "dash",
    worktickets: "work", workticket: "work", helpdesk: "work",
    appointments: "appts", appointment: "appts", ticket: "tickets", specs: "spec", specsheet: "spec" }[s] || s;
  if (!SCREENS.includes(name)) throw new Error(`Unknown screen "${screen}". Try: ${SCREENS.join(", ")}`);
  if (name === "spec" && !String(arg || "").trim()) throw new Error("Say whose spec sheet: edith show spec \"<bowler name>\"");
  const wish = { id: randomUUID().slice(0, 8), screen: name, arg: arg ? String(arg).trim() : null, at: new Date(now).toISOString() };
  writeFileSync(file(config), JSON.stringify(wish));
  return `Showing the ${SAY[name]}${wish.arg ? ` for ${wish.arg}` : ""} if the EDITH app is open on the glasses.`;
}

export function currentScreen(config, now = Date.now()) {
  try {
    const wish = JSON.parse(readFileSync(file(config), "utf8"));
    if (now - Date.parse(wish.at) > FRESH_MS) return { screen: null };
    return wish;
  } catch {
    return { screen: null };
  }
}
