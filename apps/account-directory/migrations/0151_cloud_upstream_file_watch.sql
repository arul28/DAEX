-- DAEX Upstream looks for a project's rules file by itself (`lookForRules` in
-- src/cloud/upstream.ts): a project can ask before the file is there. Additive
-- only: apply before the Worker that reads it.

-- When the file was seen on the main branch. Null: not yet, so the owner does
-- not hear of the project.
alter table cloud_upstream_joins add column found_at integer;
alter table cloud_upstream_joins add column looked_at integer;
update cloud_upstream_joins set found_at = asked_at;
