-- Cloud iPhone builds on a runner: what each one is, and what it charged
-- (`src/cloud/phoneBuildMeter.ts`).
--
-- A simulator build uses credits at the live phone's price for the seconds
-- it ran. An install link's build (`unsigned_ipa`) and a TestFlight build
-- (`release`) use none: they have their own monthly allowance.
--
-- A row from before this migration keeps `kind` null and `credits` 0, so it
-- never charges, and is in the allowance only while it holds a release's key.
--
-- `reserved_seconds` is the time a start was granted (its time limit).
-- `metered_seconds` is the run time Revyl confirmed, which the charge uses.
-- `run_started_at` is when a build was first seen running: a wait for a runner
-- is free. `seconds` stays what an ended build cost DAEX. They never mix.
--
-- `phone_cap_at` is the end the build gave each of the `phone_cap_phones` live
-- phones under the person's daily cap: the time it leaves unused goes back to them.
--
-- Additive only: apply before the Worker that reads it.
alter table cloud_phone_builds add column kind text;
alter table cloud_phone_builds add column free integer;
alter table cloud_phone_builds add column credits integer not null default 0;
alter table cloud_phone_builds add column rate_milli integer;
alter table cloud_phone_builds add column credited_milli integer not null default 0;
alter table cloud_phone_builds add column ad_saved_milli integer not null default 0;
alter table cloud_phone_builds add column ad_rate_milli integer;
alter table cloud_phone_builds add column ad_mark_at integer;
alter table cloud_phone_builds add column ad_paid_until integer;
alter table cloud_phone_builds add column reserved_seconds integer not null default 0;
alter table cloud_phone_builds add column metered_seconds integer not null default 0;
alter table cloud_phone_builds add column run_started_at integer;
alter table cloud_phone_builds add column slot text;
alter table cloud_phone_builds add column chat_id text;
alter table cloud_phone_builds add column phone_cap_at integer;
alter table cloud_phone_builds add column phone_cap_phones integer;

create index if not exists cloud_phone_builds_kind on cloud_phone_builds (user_id, kind, started_at);
create index if not exists cloud_phone_builds_active on cloud_phone_builds (ended_at, started_at);
