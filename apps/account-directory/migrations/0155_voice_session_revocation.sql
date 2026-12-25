-- Track confirmed token revocation and settled spend on `voice_sessions`
-- (`src/daexVoice.ts`) so unrevoked or late-revoked zero-usage reports cannot
-- release admission holds or erase provisional spend.
--
-- `initial_hold_micros`: admission hold originally reserved at `/voice/session`.
-- `settled_cost_micros`: spend settled for this session so far.
-- `revoked_at`: server timestamp (ms) when Google confirmed deleting the
--   session's exact minted ephemeral token (`auth_token_hash`).
-- `auth_token_hash`: SHA-256 hex of the minted ephemeral token suffix.
--
-- Additive only: apply this migration before deploying the Worker that reads it.
alter table voice_sessions add column initial_hold_micros integer not null default 0;
alter table voice_sessions add column settled_cost_micros integer not null default 0;
alter table voice_sessions add column revoked_at integer;
alter table voice_sessions add column auth_token_hash text;

-- Backfill unsettled in-flight sessions so a post-deploy usage→revoke sequence
-- still prorates against the original admission hold (already-settled legacy
-- rows keep initial_hold_micros = 0 and are treated as pre-migration rows).
update voice_sessions
set initial_hold_micros = max(reserved_cost_micros, provisional_cost_micros)
where settled_at is null and initial_hold_micros = 0;
