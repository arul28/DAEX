-- A signed release's build secret (`build.release`, src/cloud/phoneRevylBuild.ts
-- `startRelease`): the id of the Revyl build secret that holds the account's
-- App Store Connect key for that one build. Set when the release claims the
-- account's build and makes the secret; cleared once the secret is deleted,
-- which happens when the build ends (`endBuild`), at once when Revyl refuses
-- the start, or at the account's next build for one that lapsed or was never
-- read again (`dropEndedReleaseSecrets`). Null for every other build.
-- Additive only: apply before the Worker that reads it.
alter table cloud_phone_builds add column secret_ref text;
