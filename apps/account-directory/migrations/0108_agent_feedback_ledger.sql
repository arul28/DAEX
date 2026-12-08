-- Opt-in account-linked Agent Friction & Feedback Ledger.
-- `account_ledger_access`: per-account opt-in flag (off by default, togglable per account).
-- `agent_feedback_ledger`: scrubbed DAEX/CLI/workflow friction & user sentiment entries,
--   upserted per (user_id, session_id, entry_key).
-- `agent_feedback_ledger_days`: daily per-account write budget counter to bound D1 writes.

CREATE TABLE IF NOT EXISTS account_ledger_access (
  user_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  clear_generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_feedback_ledger (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  machine_key TEXT,
  category TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  severity TEXT NOT NULL,
  surface TEXT NOT NULL,
  summary TEXT NOT NULL,
  wish TEXT,
  user_sentiment TEXT,
  command_or_error TEXT,
  hit_count INTEGER NOT NULL DEFAULT 1,
  daex_version TEXT,
  channel TEXT,
  os TEXT,
  arch TEXT,
  provider TEXT,
  model TEXT,
  chat_mode TEXT,
  is_cloud INTEGER NOT NULL DEFAULT 0,
  is_remote INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_feedback_ledger_updated
  ON agent_feedback_ledger (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_feedback_ledger_user_updated
  ON agent_feedback_ledger (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_feedback_ledger_category_updated
  ON agent_feedback_ledger (category, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_feedback_ledger_days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_agent_feedback_ledger_days_day
  ON agent_feedback_ledger_days (day);
