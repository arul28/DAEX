-- Texting a scout from the phone's Messages app (`cloud/scoutTexts.ts`): one
-- row per account, since each person texts one scout. An `off` row keeps only
-- its relay hook, so turning texting on again makes no second one.
create table scout_texts (
  user_id text primary key,
  -- pending (waiting for the person's first text) | on | off
  state text not null default 'off',
  bot_id text,
  -- {phone, name}, sealed with the account's own key.
  sealed text,
  -- Keyed hash of the phone: how an incoming text finds its account.
  phone_hash text,
  phone_last4 text,
  -- The scout's face for its contact card, base64 JPEG.
  photo text,
  -- Photon's seat, and the shared number it gave.
  assignment_id text,
  number text,
  space_id text,
  sender_id text,
  person_id text,
  -- The code in the person's first text, which proves the phone is theirs.
  code text,
  code_expires_at integer,
  -- Set while a setup runs, so an account has one at a time.
  setup_at integer,
  -- The webhook relay hook that carries texts to the scout's home computer.
  hook_id text,
  sealed_hook text,
  -- When the hello and contact card fell due (0 once they went), and tries so far.
  card_due integer not null default 0,
  card_tries integer not null default 0,
  turned_on_at integer,
  last_text_at integer,
  -- When the scout's home last took a text, and when the person was told it looks off.
  taken_at integer,
  told_offline_at integer,
  warned_first_at integer,
  warned_last_at integer,
  -- What last kept a text or a setup from working (`CloudScoutTextsProblem`).
  problem text,
  problem_at integer,
  created_at integer not null,
  updated_at integer not null
);
-- One account per phone.
create unique index scout_texts_phone on scout_texts (phone_hash) where phone_hash is not null;
create index scout_texts_state on scout_texts (state, last_text_at);

-- What was already handled or handed out, by Photon's id: an incoming text
-- (`text`), a tapped choice (`vote`), a question this account was sent
-- (`poll`), a file this account may read (`file`), something counted or said
-- once (`limit`). Pruned after a few days.
create table scout_text_marks (
  id text primary key,
  user_id text not null,
  kind text not null,
  at integer not null
);
create index scout_text_marks_at on scout_text_marks (at);
create index scout_text_marks_user on scout_text_marks (user_id);
