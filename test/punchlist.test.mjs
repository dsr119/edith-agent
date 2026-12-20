import { test } from "node:test";
import assert from "node:assert/strict";
import { readDocs, toSql } from "../tools/punchlist-to-sql.mjs";
import { run } from "../bin/edith.mjs";
import { fakeWorld, testConfig } from "./helpers.mjs";

const lines = [
  '{"notice":"...","data":{"color":"rose","column":"doing","createdAt":1794328684570,"due":null,"id":"pj1","notes":"","order":-3,"tags":[],"title":"SSD Swap","updatedAt":1794328689063},"id":"pj1","version":2}',
  '{"notice":"...","data":{"completedAt":null,"createdAt":1794328656048,"done":false,"due":"2026-12-21","id":"tk1","important":true,"notes":"it\'s messy","projectId":"pj1","tags":["iu19"],"time":null,"title":"Buy the SSD","updatedAt":1794328656048},"id":"tk1","version":1}',
  '{"notice":"...","data":{"completedAt":1794582621211,"createdAt":1794328605671,"done":true,"due":"2026-11-10","id":"tk2","important":false,"notes":"","projectId":null,"tags":[],"title":"Fill tire with air","updatedAt":1794582621211},"id":"tk2","version":5}',
  "not json",
].join("\n");

test("Punchlist documents import into D1 shape, and re-importing changes nothing", async () => {
  const docs = readDocs(lines);
  assert.equal(docs.length, 3);
  const sql = toSql(docs);
  const w = fakeWorld();
  for (let pass = 0; pass < 2; pass++) for (const stmt of sql.split("\n")) w.db.exec(stmt);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM todos").get().n, 2);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM projects").get().n, 1);
  const t = w.db.prepare("SELECT * FROM todos WHERE uid = 'tk1'").get();
  assert.equal(t.notes, "it's messy");
  assert.equal(t.important, 1);
  assert.equal(t.tags, '["iu19"]');
  assert.equal(t.project_uid, "pj1");
  assert.equal(w.db.prepare("SELECT completed_at FROM todos WHERE uid = 'tk2'").get().completed_at, "2026-11-13T15:10:21.211Z");

  const lines2 = [];
  await run(["todo", "list"], { config: testConfig(), fetchFn: w.fetchFn, out: (s) => lines2.push(s) });
  assert.equal(lines2[0], "#2 * Buy the SSD (due 2026-12-21, SSD Swap) #iu19");
});
