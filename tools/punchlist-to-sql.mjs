#!/usr/bin/env node
// Turns Punchlist's stored tasks and projects (one JSON document per line, as
// Claude's artifact database tools export them) into SQL for the EDITH D1
// database. Safe to run again: rows are matched on Punchlist's id (uid).
//
//   node tools/punchlist-to-sql.mjs tasks.jsonl projects.jsonl > import.sql
import { readFileSync } from "node:fs";

const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

export function readDocs(text) {
  const docs = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf("{");
    if (at < 0) continue;
    try {
      const d = JSON.parse(line.slice(at));
      if (d && d.data && d.data.id) docs.push(d.data);
    } catch { /* not a document line */ }
  }
  return docs;
}

export const isProject = (d) => "column" in d || "color" in d;

export function projectSql(p) {
  const now = new Date().toISOString();
  return `INSERT INTO projects (uid, title, notes, due, status, color, sort_order, tags, created_at, updated_at) VALUES (${[
    q(p.id), q(p.title || "Untitled project"), q(p.notes || ""), q(p.due || null), q(p.column || "backlog"), q(p.color || "blue"),
    q(Number(p.order) || 0), q(JSON.stringify(p.tags || [])), q(iso(p.createdAt) || now), q(iso(p.updatedAt) || now),
  ].join(", ")}) ON CONFLICT(uid) DO UPDATE SET title = excluded.title, notes = excluded.notes, due = excluded.due, status = excluded.status, color = excluded.color, sort_order = excluded.sort_order, tags = excluded.tags, updated_at = excluded.updated_at;`;
}

export function taskSql(t) {
  const now = new Date().toISOString();
  return `INSERT INTO todos (uid, title, notes, due, time_of_day, important, tags, project_uid, done, completed_at, created_at, updated_at) VALUES (${[
    q(t.id), q(t.title || "Untitled"), q(t.notes || ""), q(t.due || null), q(t.time || null), t.important ? 1 : 0,
    q(JSON.stringify(t.tags || [])), q(t.projectId || null), t.done ? 1 : 0, q(t.done ? iso(t.completedAt) : null),
    q(iso(t.createdAt) || now), q(iso(t.updatedAt) || now),
  ].join(", ")}) ON CONFLICT(uid) DO UPDATE SET title = excluded.title, notes = excluded.notes, due = excluded.due, time_of_day = excluded.time_of_day, important = excluded.important, tags = excluded.tags, project_uid = excluded.project_uid, done = excluded.done, completed_at = excluded.completed_at, updated_at = excluded.updated_at;`;
}

export function toSql(docs) {
  // Projects first, oldest first, so their numbers follow the order Doug made them.
  const byAge = (a, b) => (a.createdAt || 0) - (b.createdAt || 0);
  const projects = docs.filter(isProject).sort(byAge);
  const tasks = docs.filter((d) => !isProject(d)).sort(byAge);
  return [...projects.map(projectSql), ...tasks.map(taskSql)].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const docs = process.argv.slice(2).flatMap((f) => readDocs(readFileSync(f, "utf8")));
  console.log(toSql(docs));
}
