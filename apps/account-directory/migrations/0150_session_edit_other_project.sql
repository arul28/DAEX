-- A subagent deleted with its chat while their DAEX Cloud computer was not
-- awake, and saved from another repository or lane than the chat's, so it can
-- be in another project: 1. The computer deletes subagents only in the
-- projects it has open, so this one's delete stays for its own project
-- (`finishEdit` in `src/cloud/sessionEdits.ts`).
-- Additive only: a Worker from before it never reads it.
alter table cloud_session_edits add column other_project integer;
