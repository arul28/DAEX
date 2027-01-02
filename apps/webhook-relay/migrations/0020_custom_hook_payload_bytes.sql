-- Track stored sender-controlled payload bytes (body + headers_json + query) on
-- custom_hook_events so per-hook and per-account storage budgets sum off covering
-- indexes without scanning body overflow pages on every delivery.
alter table custom_hook_events add column payload_bytes integer not null default 0;

update custom_hook_events
set payload_bytes = length(cast(body as blob)) + length(cast(headers_json as blob)) + length(cast(query as blob))
where payload_bytes = 0;

create index if not exists idx_custom_hook_events_hook_bytes
  on custom_hook_events(hook_id, payload_bytes);

create index if not exists idx_custom_hook_events_account_bytes
  on custom_hook_events(account_id, payload_bytes);
