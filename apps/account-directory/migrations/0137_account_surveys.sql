-- Account-wide suppression and delivery receipts. No responses or free text.
create table account_survey_history (
  user_id text primary key, first_seen_at integer not null, last_active_at integer not null,
  previous_active_at integer, launches integer not null, last_launch text not null, last_shown_at integer
);
create table account_survey_days (
  user_id text not null, day integer not null, primary key(user_id,day)
);
create table account_survey_seen (
  user_id text not null, survey_id text not null, shown_at integer not null, primary key(user_id,survey_id)
);
create table account_survey_offers (
  offer_id text primary key, user_id text not null, survey_id text not null, surface text not null,
  schema_hash text not null, expires_at integer not null,
  state text not null check(state in ('reserved','shown','sent','dismissed'))
);
create unique index account_survey_reserved on account_survey_offers(user_id) where state = 'reserved';
create index account_survey_offers_user on account_survey_offers(user_id, survey_id);
create table account_survey_events (
  user_id text not null, event_id text not null, offer_id text not null, kind text not null,
  fingerprint text not null, claimed_at integer not null, accepted_at integer,
  primary key (user_id,event_id)
);
create unique index account_survey_sending on account_survey_events(offer_id) where accepted_at is null;
create index if not exists account_survey_events_offer_shown
  on account_survey_events(offer_id, kind) where accepted_at is not null;
