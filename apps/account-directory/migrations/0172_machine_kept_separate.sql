-- NULL means this machine has never reported an isolation preference.
ALTER TABLE machines ADD COLUMN kept_separate INTEGER CHECK (kept_separate IN (0, 1));
