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

-- To-dos and projects mirror Punchlist (Doug's to-do artifact) field for
-- field, so Punchlist and the glasses share one list. `id` is the short
-- number the agent says out loud (#12); `uid` is Punchlist's own id.
CREATE TABLE IF NOT EXISTS todos (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  uid          TEXT    NOT NULL UNIQUE,
  title        TEXT    NOT NULL,
  notes        TEXT    NOT NULL DEFAULT '',
  due          TEXT,                         -- YYYY-MM-DD
  time_of_day  TEXT,                         -- Punchlist's time-of-day choice, or NULL
  important    INTEGER NOT NULL DEFAULT 0,   -- Punchlist's star
  tags         TEXT    NOT NULL DEFAULT '[]',-- JSON array, e.g. ["iu19"]
  project_uid  TEXT,                         -- projects.uid when it's a subtask
  done         INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT                          -- soft delete
);
CREATE INDEX IF NOT EXISTS todos_open ON todos (deleted_at, done, due);

CREATE TABLE IF NOT EXISTS projects (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  uid          TEXT    NOT NULL UNIQUE,
  title        TEXT    NOT NULL,
  notes        TEXT    NOT NULL DEFAULT '',
  due          TEXT,
  status       TEXT    NOT NULL DEFAULT 'backlog', -- backlog | todo | doing | done (Punchlist board column)
  color        TEXT    NOT NULL DEFAULT 'blue',
  sort_order   REAL    NOT NULL DEFAULT 0,
  tags         TEXT    NOT NULL DEFAULT '[]',
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS projects_board ON projects (deleted_at, status, sort_order);
