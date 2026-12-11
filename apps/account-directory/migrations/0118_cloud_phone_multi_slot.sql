-- Tester-only multi-slot cloud iPhone support (src/cloud/phones.ts, phoneBeta.ts).
-- Regular accounts stay strictly at max_phones = 1 on slot = 'default'.
-- Additive only: apply before the Worker that reads it.

alter table cloud_phones add column slot text not null default 'default';
create index if not exists idx_cloud_phones_user_slot_live on cloud_phones (user_id, slot, state) where state = 'live';

alter table cloud_phone_beta add column max_phones integer not null default 1;
