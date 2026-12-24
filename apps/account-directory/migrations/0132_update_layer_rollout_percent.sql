-- Traffic Cop: percentage rollout of fast signed layers on a track's
-- `default` ring (`src/updates/healthReports.ts`, `src/updates/manifestEndpoint.ts`).
--
-- layer_rollout_percent: share (0..100) of signed-in accounts that the
-- `default` ring's layer offer is served to, by a stable per-account SHA-256
-- bucket, so raising it only adds accounts. NULL means the track default:
-- 100 on `beta` (today's behavior), 0 on `stable` (no fast layers until the
-- owner sets a percentage). Named rings with their own pin are never gated.
--
-- Additive only: apply this migration before deploying the Worker that reads it.

alter table update_rollout_policies
  add column layer_rollout_percent integer
  check (layer_rollout_percent is null or (layer_rollout_percent >= 0 and layer_rollout_percent <= 100));
