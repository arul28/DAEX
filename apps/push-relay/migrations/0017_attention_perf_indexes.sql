-- Partial composite indexes and Live Activity evaluation cache for steady-state
-- 30-second presence heartbeats (`attention.ts`, `liveActivity.ts`).
create index if not exists idx_attention_items_user_machine_alertable
  on attention_items(user_id, machine_key, updated_at desc)
  where seen_at is null and dismissed_at is null;

create index if not exists idx_attention_items_user_machine_ack
  on attention_items(user_id, machine_key, account_revision desc)
  where seen_at is not null or dismissed_at is not null;

alter table attention_devices add column live_activity_eval_key text;
alter table attention_devices add column live_activity_eval_until text;

alter table attention_revisions add column items_truncated_revision integer;
alter table attention_revisions add column items_truncated integer;
