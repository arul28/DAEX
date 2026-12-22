-- One-to-one extensions keep this migration replayable. Moves predating
-- authoritative manifests have no proof and cannot authorize cleanup.
create table if not exists daex_hosted_publish_manifests (
  move_id text primary key references daex_hosted_repo_publish_moves(move_id) on delete cascade,
  source_manifest_json text not null,
  private_save_refs_json text not null,
  has_unique_private_saves integer not null,
  saves_acknowledged_at integer,
  github_verified_at integer,
  transfer_phase text
);

create table if not exists daex_hosted_cleanup (
  project_id text primary key references daex_hosted_repos(project_id) on delete cascade,
  failures integer not null default 0,
  next_cleanup_attempt_at integer,
  claimed_at integer
);
