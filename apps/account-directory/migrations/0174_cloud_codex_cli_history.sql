-- A Codex CLI fork may depend on earlier files. Only the committed upload
-- that included those turns can vouch for itself, even after a rollback.
alter table cloud_fork_capsules add column codex_cli_verified_key text;
create index cloud_unverified_codex_cli on cloud_fork_capsules(user_id, instance_id)
  where session_kind = 'cli' and provider = 'codex' and committed_at is not null
    and codex_cli_verified_key is not r2_key;
