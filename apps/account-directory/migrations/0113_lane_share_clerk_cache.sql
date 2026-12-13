-- Cache of Clerk verified emails and display names for lane sharing
-- (`src/laneShares/shareRows.ts`, updated via Clerk webhooks in `signupAnalytics.ts`).
-- Avoids a live Clerk Backend API call on every `GET /lane-shares/received` while
-- keeping `user.updated` / `user.deleted` changes fresh.
create table if not exists lane_share_clerk_cache (
  user_id text primary key,
  verified_emails_json text not null,
  display_name text,
  updated_at integer not null
);
