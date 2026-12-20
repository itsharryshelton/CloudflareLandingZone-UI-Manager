-- Audit log of actions taken through the UI (refreshes, update pull requests).
-- `detail` holds JSON; `at` is an ISO 8601 UTC timestamp.
CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  email  TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  pr_url TEXT
);

CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
