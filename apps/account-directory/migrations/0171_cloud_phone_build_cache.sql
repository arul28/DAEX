-- Cloud iPhone builds that a later build may use again
-- (`src/cloud/phoneBuildCache.ts`).
--
-- One row is one finished simulator build of one account. `cache_key` is a
-- hash of everything that changes what a build makes, except the source: the
-- project, the folder, the scheme, the configuration, the Xcode image, the
-- kind of project and the recipe's own version. So a Debug build is never
-- found for a Release one. `source_fingerprint` names the exact source.
-- `native_fingerprint` names an Expo app's native code alone.
--
-- `cloud_phone_builds` keeps the same identity while a build runs. The minute
-- tick can then record the build when no DAEX app follows it. `cache_key` goes
-- back to null when the build is recorded or when it failed.
--
-- `version_id` is an id, never a download link.
--
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_phone_build_cache (
  user_id text not null,
  cache_key text not null,
  source_fingerprint text not null,
  native_fingerprint text,
  configuration text not null,
  image text not null,
  recipe_version integer not null,
  app_id text not null,
  version_id text not null,
  job text not null,
  bundle_id text,
  created_at integer not null,
  last_verified_at integer not null,
  primary key (user_id, cache_key, source_fingerprint)
);
create index if not exists cloud_phone_build_cache_native on cloud_phone_build_cache (user_id, cache_key, native_fingerprint);
create index if not exists cloud_phone_build_cache_age on cloud_phone_build_cache (created_at);
create index if not exists cloud_phone_build_cache_account_age on cloud_phone_build_cache (user_id, created_at);

alter table cloud_phone_builds add column cache_key text;
alter table cloud_phone_builds add column source_fingerprint text;
alter table cloud_phone_builds add column native_fingerprint text;
alter table cloud_phone_builds add column cache_configuration text;
alter table cloud_phone_builds add column cache_image text;
alter table cloud_phone_builds add column recipe_version integer;
create index if not exists cloud_phone_builds_unrecorded on cloud_phone_builds (ended_at) where cache_key is not null;
