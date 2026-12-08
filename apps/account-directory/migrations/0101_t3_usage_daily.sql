-- The model registry's history of T3 Code usage (README, "Model registry").
-- slopalytics.com serves only a rolling 30 days, so each refresh upserts the
-- file's days here and DAEX Router can look further back later.
--
-- One row per UTC day, T3 harness id (`claudeAgent`, `codex`, ..., `other`)
-- and T3 model name, `Unreported model` and `Other models` included so a
-- share can always be taken of every turn. The counts are T3's own units:
-- each day scaled to 100,000 turns across every harness, not raw turns.
-- `subagent_reported` counts the turns that said whether they started
-- subagents, `subagents` the ones that did; `timed_turns` and `duration_ms`
-- cover completed turns only. About 105 rows a day; the refresh deletes days
-- older than 400 in the same batch as its upsert, so the table stays near
-- 42,000 rows.
create table if not exists t3_usage_daily (
  day text not null,
  harness text not null,
  model text not null,
  terminal integer not null,
  completed integer not null,
  failed integer not null,
  interrupted integer not null,
  subagent_reported integer not null,
  subagents integer not null,
  timed_turns integer not null,
  duration_ms integer not null,
  updated_at integer not null,
  primary key (day, harness, model)
);
