-- Multi-slot Cloud iPhone tester override + explicit session extension ceiling.
-- Regular users stay strictly capped at max_phones = 1 (zero behavior change).
-- Testers on cloud_phone_beta can be granted max_phones > 1 to run concurrent slots.

alter table cloud_phones add column slot text not null default 'default';
alter table cloud_phones add column max_end_at integer;
create index if not exists idx_cloud_phones_user_slot_live on cloud_phones (user_id, slot, state, created_at desc);

alter table cloud_phone_beta add column max_phones integer not null default 1;
alter table cloud_phone_beta_pending add column max_phones integer not null default 1;

create table if not exists cloud_phone_slots (
  user_id text not null,
  slot text not null,
  created_at integer not null,
  primary key (user_id, slot)
);
