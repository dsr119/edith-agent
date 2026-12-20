-- EDITH's own database (Cloudflare D1, free plan). Kept apart from the
-- ProShop and Speccy Supabase projects on purpose.
-- Apply: wrangler d1 execute edith --remote --file d1/schema.sql
--   (or paste into the D1 console). Safe to run again.

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT    NOT NULL,              -- ISO time, UTC
  request_id  TEXT,                          -- ties one glasses request to its tool calls
  source      TEXT    NOT NULL,              -- glasses | openclaw | cli | todo-app
  kind        TEXT    NOT NULL,              -- request | reply | tool | alert | error
  agent       TEXT,                          -- openclaw | claude-code | ...
  name        TEXT,                          -- tool or command name
  input       TEXT,                          -- what went in (what Doug said, tool args)
  output      TEXT,                          -- what came back
  ms          INTEGER,                       -- how long it took
  ok          INTEGER NOT NULL DEFAULT 1,    -- 0 = failed
  error       TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log (ts);
CREATE INDEX IF NOT EXISTS audit_log_request ON audit_log (request_id);

CREATE TABLE IF NOT EXISTS todos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT    NOT NULL,
  notes       TEXT,
  due         TEXT,                          -- YYYY-MM-DD
  list        TEXT    NOT NULL DEFAULT 'inbox',
  priority    INTEGER NOT NULL DEFAULT 0,    -- higher = more urgent
  done        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  deleted_at  TEXT                           -- soft delete
);
CREATE INDEX IF NOT EXISTS todos_open ON todos (deleted_at, done, due);
