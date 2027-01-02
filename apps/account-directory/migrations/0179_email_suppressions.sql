-- Privacy-safe suppression list populated by Resend's webhook (`POST /webhooks/resend`)
-- on permanent bounces (`email.bounced`) and spam complaints (`email.complained`).
-- Keyed by keyed HMAC-SHA256 of the normalized lowercase address so no raw email
-- address is stored in D1.
CREATE TABLE IF NOT EXISTS email_suppressions (
  email_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  bounce_type TEXT,
  last_email_id TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_suppressions_updated_at
  ON email_suppressions(updated_at);
