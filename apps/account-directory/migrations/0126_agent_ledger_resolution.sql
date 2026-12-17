ALTER TABLE agent_feedback_ledger ADD COLUMN resolved_at INTEGER;
ALTER TABLE agent_feedback_ledger ADD COLUMN resolved_note TEXT;
-- Reject pre-reopen status retries without moving the report's pagination cursor.
ALTER TABLE agent_feedback_ledger ADD COLUMN reopened_at INTEGER;
