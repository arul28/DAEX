-- Hung-VM / runaway timed-wake / zero-work auto-wake guards and wake attribution (Linux + Mac).
-- Stored in a dedicated side table so `cloud_computers` stays under D1's 100-column table limit.
-- `guard_active_at` tracks genuine server-observed activity (`POST /use` !busy, `POST /activity` runningAgents > 0,
-- explicit human wakes) so older brains' `POST /disk-usage` writes cannot reset runaway wake caps.
CREATE TABLE IF NOT EXISTS cloud_wake_guards (
  instance_id TEXT PRIMARY KEY,
  guard_active_at INTEGER,
  active_work_at INTEGER,
  pending_wake_detail TEXT,
  timed_wake_streak INTEGER NOT NULL DEFAULT 0,
  timed_wake_streak_active_at INTEGER,
  timed_wake_window_start INTEGER,
  timed_wake_last_at INTEGER,
  zero_work_wake_streak INTEGER NOT NULL DEFAULT 0,
  zero_work_wake_active_at INTEGER,
  wake_guard_until INTEGER,
  updated_at INTEGER NOT NULL
);

ALTER TABLE cloud_power_log ADD COLUMN wake_detail TEXT;
