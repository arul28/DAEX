-- Rowid-tail indexes for Linear and Cursor event drains (matching 0011_query_cost_indexes.sql).
-- In SQLite, non-WITHOUT-ROWID secondary indexes implicitly append `rowid` as
-- their trailing key column, so indexing the exact equality predicate columns
-- turns `where ... and rowid > ? order by rowid asc limit ?` and
-- `where ... order by rowid desc limit ?` into direct index range seeks with
-- no temp B-tree sort.

create index if not exists idx_linear_events_account_org_seq
  on linear_events(account_id, org_id);
create index if not exists idx_linear_events_org_seq
  on linear_events(org_id);
create index if not exists idx_cursor_events_account_seq
  on cursor_events(account_id);
create index if not exists idx_cursor_events_secret_seq
  on cursor_events(secret_id);
