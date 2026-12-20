// Doug's TODO list in D1. Deletes are soft (deleted_at), like the shop app.
import { query } from "./d1.mjs";

const FIELDS = ["title", "notes", "due", "list", "priority"];

const clean = (v) => (v === undefined || v === null || v === "" ? null : String(v).trim());

export async function listTodos(config, { list, includeDone = false, limit = 20 } = {}, fetchFn = fetch) {
  const where = ["deleted_at IS NULL"];
  const params = [];
  if (!includeDone) where.push("done = 0");
  if (list) { where.push("list = ?"); params.push(list); }
  params.push(Math.min(Math.max(Number(limit) || 20, 1), 200));
  const sql = `SELECT id, title, notes, due, list, priority, done FROM todos WHERE ${where.join(" AND ")} ORDER BY done ASC, due IS NULL, due ASC, priority DESC, id ASC LIMIT ?`;
  return (await query(config, sql, params, fetchFn)).rows;
}

export async function addTodo(config, item, fetchFn = fetch) {
  const title = clean(item.title);
  if (!title) throw new Error("A to-do needs a title");
  const now = new Date().toISOString();
  const { rows } = await query(config,
    "INSERT INTO todos (title, notes, due, list, priority, done, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?) RETURNING id, title, due, list",
    [title, clean(item.notes), clean(item.due), clean(item.list) || "inbox", Number(item.priority) || 0, now, now], fetchFn);
  return rows[0];
}

export async function updateTodo(config, id, changes, fetchFn = fetch) {
  const sets = [];
  const params = [];
  for (const f of FIELDS) {
    if (changes[f] === undefined) continue;
    sets.push(`${f} = ?`);
    params.push(f === "priority" ? Number(changes[f]) || 0 : clean(changes[f]));
  }
  if (changes.done !== undefined) { sets.push("done = ?"); params.push(changes.done ? 1 : 0); }
  if (!sets.length) throw new Error("Nothing to change");
  sets.push("updated_at = ?");
  params.push(new Date().toISOString(), Number(id));
  const { rows } = await query(config,
    `UPDATE todos SET ${sets.join(", ")} WHERE id = ? AND deleted_at IS NULL RETURNING id, title, due, list, done`, params, fetchFn);
  if (!rows.length) throw new Error(`No to-do #${id}`);
  return rows[0];
}

export async function removeTodo(config, id, fetchFn = fetch) {
  const { rows } = await query(config,
    "UPDATE todos SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING id, title",
    [new Date().toISOString(), new Date().toISOString(), Number(id)], fetchFn);
  if (!rows.length) throw new Error(`No to-do #${id}`);
  return rows[0];
}

export function speakTodos(rows) {
  if (!rows.length) return "Nothing on the list.";
  return rows.map((r) => `#${r.id} ${r.title}${r.due ? ` (due ${r.due})` : ""}${r.done ? " [done]" : ""}`).join("\n");
}
