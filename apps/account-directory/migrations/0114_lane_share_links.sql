-- Lane sharing without typing an email (src/laneShares/links.ts, contract.ts):
-- share links, join requests ("knocks"), invites bound to a GitHub account,
-- and the owner's guest wake setting for a lane on a DAEX Cloud computer.
--
-- Nothing here holds rights. A link or a request names a preset label only;
-- the lane's machine stores the rights (an approve goes through it, and a
-- one-use link's rights were stored on it when the link was made). A grant
-- made from a link or a request is an ordinary `lane_shares` row.

-- A lane's share links.
--   `knock`: one live per lane. Anyone signed in to DAEX who opens it may ask
--   to join; nobody gets in without the owner's approve. Its address is `id`
--   (an address only: it opens nothing). Reset = revoke it and make another.
--   `once`: the first account that opens it gets the share at once, with the
--   link's preset. Its address is a secret token shown once; only its SHA-256
--   is kept (`token_hash`). It lives 24 h and is used once.
create table if not exists lane_share_links (
  id text primary key,
  kind text not null check (kind in ('knock', 'once')),
  token_hash text,
  giver_user_id text not null,
  machine_key text not null,
  repo_key text not null,
  lane_id text not null,
  giver_label text,
  project_label text,
  lane_label text,
  preset text not null check (preset in ('watch', 'comment', 'suggest', 'collaborate')),
  risk text not null check (risk in ('low', 'medium', 'high')),
  ends_at integer,
  expires_at integer,
  created_at integer not null,
  updated_at integer not null,
  revoked_at integer,
  claimed_at integer,
  claimed_by text,
  grant_id text
);

create unique index if not exists idx_lane_share_links_knock
  on lane_share_links(giver_user_id, lane_id) where kind = 'knock' and revoked_at is null;
create unique index if not exists idx_lane_share_links_token
  on lane_share_links(token_hash) where token_hash is not null;
create index if not exists idx_lane_share_links_lane
  on lane_share_links(giver_user_id, lane_id, created_at desc);

-- Requests to the owner of a lane.
--   `join`: an account asks for a share (through the knock link, or an
--   invite opened while signed in to another account).
--   `upgrade`: the guest of an active grant asks for more access.
--   `wake`: the guest of an active grant asks the owner to wake the lane's
--   sleeping DAEX Cloud computer.
-- The requester's name, address and GitHub login come from Clerk at request
-- time, never from the requester's own words; `note` is the requester's
-- text, cleaned, shown only to the owner.
create table if not exists lane_share_requests (
  id text primary key,
  kind text not null check (kind in ('join', 'upgrade', 'wake')),
  giver_user_id text not null,
  machine_key text not null,
  repo_key text not null,
  lane_id text not null,
  giver_label text,
  project_label text,
  lane_label text,
  link_id text,
  grant_id text,
  requester_user_id text not null,
  requester_label text,
  requester_email text,
  requester_github_login text,
  wanted_preset text check (wanted_preset is null or wanted_preset in ('watch', 'comment', 'suggest', 'collaborate')),
  note text,
  state text not null check (state in ('pending', 'approved', 'denied', 'withdrawn', 'expired')),
  created_at integer not null,
  updated_at integer not null,
  decided_at integer,
  result_grant_id text
);

-- One open request per person, lane and kind: a second ask refreshes it.
create unique index if not exists idx_lane_share_requests_open
  on lane_share_requests(giver_user_id, lane_id, requester_user_id, kind) where state = 'pending';
create index if not exists idx_lane_share_requests_giver
  on lane_share_requests(giver_user_id, state, created_at desc);
create index if not exists idx_lane_share_requests_requester
  on lane_share_requests(requester_user_id, created_at desc);
create index if not exists idx_lane_share_requests_lane
  on lane_share_requests(giver_user_id, lane_id, requester_user_id, kind, decided_at);

-- The owner's guest wake setting for one lane. Default (no row): a guest can
-- use the lane only while its cloud computer is awake, and can only ask the
-- owner to wake it. `guest_wake = 1`: a guest may wake it, until the awake
-- time guests started today reaches `guest_wake_minutes`.
create table if not exists lane_share_lane_settings (
  giver_user_id text not null,
  lane_id text not null,
  guest_wake integer not null default 0,
  guest_wake_minutes integer not null default 120,
  updated_at integer not null,
  primary key (giver_user_id, lane_id)
);

-- Each wake a guest started, to count the day's guest-started awake time:
-- from `woken_at` to the computer's next sleep or stop in `cloud_power_log`.
create table if not exists lane_share_guest_wakes (
  id text primary key,
  giver_user_id text not null,
  lane_id text not null,
  grant_id text not null,
  instance_id text not null,
  day text not null,
  woken_at integer not null
);
create index if not exists idx_lane_share_guest_wakes_day
  on lane_share_guest_wakes(giver_user_id, lane_id, day);

-- A grant's origin, and an invite bound to a GitHub account instead of an
-- address: `receiver_email` holds `github:<GitHub user id>` and the account
-- that signs in with that VERIFIED GitHub identity may accept it.
alter table lane_shares add column origin text;
alter table lane_shares add column link_id text;
alter table lane_shares add column receiver_github_login text;
