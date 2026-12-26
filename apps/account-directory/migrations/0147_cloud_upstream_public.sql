-- DAEX Upstream for everyone (src/cloud/upstreamPublic.ts): a project's own
-- rules, and the projects that ask to join. Additive only: apply before the
-- Worker that reads it.

-- The project's rules file (`.github/upstream.yml`) was there once: from then
-- on, a project without it takes part no more.
alter table cloud_upstream_projects add column with_rules integer not null default 0;

-- Projects waiting for the owner's yes (`scripts/cloud-owner.mjs upstream`).
create table if not exists cloud_upstream_joins (
  repo text primary key collate nocase,
  github_id integer not null,
  asked_at integer not null,
  -- When the owner got the email that names it; null until then.
  told_at integer
);
create index if not exists idx_cloud_upstream_joins_untold on cloud_upstream_joins (asked_at) where told_at is null;
