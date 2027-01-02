-- ChatGPT sign-ins for Codex on DAEX Cloud (`src/codexPlan`). One row per
-- account a person saved; only this server renews it. `login_sealed` holds the
-- email, plan, tokens and account ids, sealed with the person's own key
-- (`cloud/seal.ts`). `identity_hash` finds the same ChatGPT account again
-- without a readable id.
CREATE TABLE IF NOT EXISTS codex_plans (
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  login_sealed TEXT NOT NULL,
  access_expires_at INTEGER NOT NULL,
  renew_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  generation INTEGER NOT NULL DEFAULT 1,
  lease_id TEXT,
  lease_until INTEGER,
  refresh_not_before INTEGER,
  refresh_failures INTEGER NOT NULL DEFAULT 0,
  issued_at INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_codex_plans_identity ON codex_plans(user_id, identity_hash);
CREATE INDEX IF NOT EXISTS idx_codex_plans_renew ON codex_plans(state, renew_at);

-- A device-code sign-in in progress. Deleted a day after it ends.
CREATE TABLE IF NOT EXISTS codex_plan_sign_ins (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting',
  code_sealed TEXT,
  interval_sec INTEGER NOT NULL,
  poll_not_before INTEGER NOT NULL,
  saved_account_id TEXT,
  message TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_codex_plan_sign_ins_user ON codex_plan_sign_ins(user_id, account_id, state);
CREATE INDEX IF NOT EXISTS idx_codex_plan_sign_ins_created ON codex_plan_sign_ins(created_at);
