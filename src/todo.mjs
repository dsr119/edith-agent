// Doug's to-dos and projects in D1, shaped like Punchlist (his to-do
// artifact) so both share one list. Deletes are soft (deleted_at).
import { randomBytes } from "node:crypto";
import { query } from "./d1.mjs";

export const STATUSES = ["backlog", "todo", "doing", "done"];

// Same shape as Punchlist's ids: time in base 36 plus random letters.
export const newUid = () => Date.now().toString(36) + randomBytes(4).toString("hex").slice(0, 6);

const nowIso = () => new Date().toISOString();
const clean = (v) => (v === undefined || v === null ? null : String(v).trim() || null);

export function parseTags(v) {
  if (v === undefined || v === null || v === "") return [];
  const list = Array.isArray(v) ? v : String(v).split(",");
  return [...new Set(list.map((t) => String(t).trim().replace(/^#/, "").toLowerCase()).filter(Boolean))];
}
const tagsOf = (row) => { try { return JSON.parse(row.tags || "[]"); } catch { return []; } };

const TODO_COLS = "t.id, t.uid, t.title, t.notes, t.due, t.time_of_day, t.important, t.tags, t.done, t.project_uid, p.title AS project";

export async function listTodos(config, { tag, important = false, includeDone = false, project, limit = 20 } = {}, fetchFn = fetch) {
  const where = ["t.deleted_at IS NULL"];
  const params = [];
  if (!includeDone) where.push("t.done = 0");
  if (important) where.push("t.important = 1");
  if (tag) { where.push("EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = ?)"); params.push(parseTags(tag)[0]); }
  if (project) {
    const p = await findProject(config, project, fetchFn);
    where.push("t.project_uid = ?");
    params.push(p.uid);
  }
  params.push(Math.min(Math.max(Number(limit) || 20, 1), 200));
  const sql = `SELECT ${TODO_COLS} FROM todos t LEFT JOIN projects p ON p.uid = t.project_uid
    WHERE ${where.join(" AND ")} ORDER BY t.done ASC, t.important DESC, t.due IS NULL, t.due ASC, t.id ASC LIMIT ?`;
  return (await query(config, sql, params, fetchFn)).rows;
}

export async function addTodo(config, item, fetchFn = fetch) {
  const title = clean(item.title);
  if (!title) throw new Error("A to-do needs a title");
  const project = item.project ? await findProject(config, item.project, fetchFn) : null;
  const now = nowIso();
  const { rows } = await query(config,
    `INSERT INTO todos (uid, title, notes, due, time_of_day, important, tags, project_uid, done, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) RETURNING id, title, due`,
    [newUid(), title, clean(item.notes) || "", clean(item.due), clean(item.time), item.important ? 1 : 0,
      JSON.stringify(parseTags(item.tags)), project ? project.uid : null, now, now], fetchFn);
  return { ...rows[0], project: project ? project.title : null };
}

export async function updateTodo(config, id, changes, fetchFn = fetch) {
  const sets = [];
  const params = [];
  const put = (col, v) => { sets.push(`${col} = ?`); params.push(v); };
  if (changes.title !== undefined) {
    if (!clean(changes.title)) throw new Error("A to-do needs a title");
    put("title", clean(changes.title));
  }
  if (changes.notes !== undefined) put("notes", clean(changes.notes) || "");
  if (changes.due !== undefined) put("due", clean(changes.due));
  if (changes.time !== undefined) put("time_of_day", clean(changes.time));
  if (changes.important !== undefined) put("important", changes.important ? 1 : 0);
  if (changes.tags !== undefined) put("tags", JSON.stringify(parseTags(changes.tags)));
  if (changes.project !== undefined) put("project_uid", changes.project ? (await findProject(config, changes.project, fetchFn)).uid : null);
  if (changes.done !== undefined) {
    put("done", changes.done ? 1 : 0);
    put("completed_at", changes.done ? nowIso() : null);
  }
  if (!sets.length) throw new Error("Nothing to change");
  put("updated_at", nowIso());
  params.push(Number(id));
  const { rows } = await query(config,
    `UPDATE todos SET ${sets.join(", ")} WHERE id = ? AND deleted_at IS NULL RETURNING id, title, due, done`, params, fetchFn);
  if (!rows.length) throw new Error(`No to-do #${id}`);
  return rows[0];
}

export async function removeTodo(config, id, fetchFn = fetch) {
  const now = nowIso();
  const { rows } = await query(config,
    "UPDATE todos SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING id, title",
    [now, now, Number(id)], fetchFn);
  if (!rows.length) throw new Error(`No to-do #${id}`);
  return rows[0];
}

export function speakTodos(rows) {
  if (!rows.length) return "Nothing on the list.";
  return rows.map((r) => {
    const bits = [];
    if (r.due) bits.push(`due ${r.due}`);
    if (r.project) bits.push(r.project);
    const tags = tagsOf(r).map((t) => `#${t}`).join(" ");
    return `#${r.id}${r.important ? " *" : ""} ${r.title}${bits.length ? ` (${bits.join(", ")})` : ""}${tags ? ` ${tags}` : ""}${r.done ? " [done]" : ""}`;
  }).join("\n");
}

// ---- projects (Punchlist's board) ----

// By "#12", "12" or a piece of the title.
export async function findProject(config, ref, fetchFn = fetch) {
  const s = String(ref).trim().replace(/^#/, "");
  const byId = /^\d+$/.test(s);
  const { rows } = await query(config,
    byId ? "SELECT id, uid, title, status FROM projects WHERE id = ? AND deleted_at IS NULL"
      : "SELECT id, uid, title, status FROM projects WHERE deleted_at IS NULL AND title LIKE ? ORDER BY length(title) LIMIT 5",
    [byId ? Number(s) : `%${s}%`], fetchFn);
  if (!rows.length) throw new Error(`No project matching "${ref}"`);
  const exact = rows.find((r) => r.title.toLowerCase() === s.toLowerCase());
  if (!exact && rows.length > 1) throw new Error(`Which project: ${rows.map((r) => `#${r.id} ${r.title}`).join(", ")}?`);
  return exact || rows[0];
}

export async function listProjects(config, { status, includeDone = false } = {}, fetchFn = fetch) {
  const where = ["p.deleted_at IS NULL"];
  const params = [];
  if (status) { where.push("p.status = ?"); params.push(checkStatus(status)); }
  else if (!includeDone) where.push("p.status <> 'done'");
  const sql = `SELECT p.id, p.title, p.status, p.due,
      (SELECT COUNT(*) FROM todos t WHERE t.project_uid = p.uid AND t.deleted_at IS NULL) AS subtasks,
      (SELECT COUNT(*) FROM todos t WHERE t.project_uid = p.uid AND t.deleted_at IS NULL AND t.done = 1) AS subtasks_done
    FROM projects p WHERE ${where.join(" AND ")}
    ORDER BY CASE p.status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 WHEN 'backlog' THEN 2 ELSE 3 END, p.sort_order, p.id`;
  return (await query(config, sql, params, fetchFn)).rows;
}

function checkStatus(s) {
  const v = String(s || "").toLowerCase().replace(/[^a-z]/g, "");
  const map = { backlog: "backlog", todo: "todo", doing: "doing", inprogress: "doing", done: "done", finished: "done" };
  if (!map[v]) throw new Error(`Status must be one of: ${STATUSES.join(", ")}`);
  return map[v];
}

export async function addProject(config, { title, status = "backlog", due, tags }, fetchFn = fetch) {
  if (!clean(title)) throw new Error("A project needs a name");
  const now = nowIso();
  const st = checkStatus(status);
  const { rows } = await query(config,
    `INSERT INTO projects (uid, title, notes, due, status, color, sort_order, tags, created_at, updated_at)
     VALUES (?, ?, '', ?, ?, 'blue', (SELECT COALESCE(MIN(sort_order), 0) - 1 FROM projects WHERE status = ?), ?, ?, ?) RETURNING id, title, status`,
    [newUid(), clean(title), clean(due), st, st, JSON.stringify(parseTags(tags)), now, now], fetchFn);
  return rows[0];
}

export async function moveProject(config, ref, status, fetchFn = fetch) {
  const p = await findProject(config, ref, fetchFn);
  const st = checkStatus(status);
  const { rows } = await query(config,
    "UPDATE projects SET status = ?, updated_at = ? WHERE id = ? RETURNING id, title, status",
    [st, nowIso(), p.id], fetchFn);
  return rows[0];
}

export function speakProjects(rows) {
  if (!rows.length) return "No projects.";
  return rows.map((r) => `#${r.id} ${r.title} [${r.status}]${r.subtasks ? ` ${r.subtasks_done}/${r.subtasks}` : ""}${r.due ? ` due ${r.due}` : ""}`).join("\n");
}
