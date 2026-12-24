-- Daily usage and estimated Gemini spend for DAEX Voice (`src/daexVoice.ts`).
-- One row per UTC day and Clerk user id, plus one fleet row (`user_id = '__all__'`)
-- for silent daily safety caps and the owner's monthly cost report (`costReport.ts`).
-- Rows are pruned after 45 days by the minute cron (`cleanupVoiceUsageDays`).
-- Account deletion (`accountDeletion.ts`) deletes the account's own rows (including
-- `sample:<user_id>` preview counters and `voice_sessions`) while keeping `__all__`
-- so fleet cost reporting stays accurate.
create table if not exists voice_usage_days (
  day text not null,
  user_id text not null,
  calls integer not null default 0,
  duration_seconds integer not null default 0,
  input_audio_tokens integer not null default 0,
  input_video_tokens integer not null default 0,
  input_text_tokens integer not null default 0,
  cached_input_tokens integer not null default 0,
  output_audio_tokens integer not null default 0,
  output_text_tokens integer not null default 0,
  estimated_cost_micros integer not null default 0,
  reserved_cost_micros integer not null default 0,
  updated_at integer not null default 0,
  primary key (day, user_id)
);

create index if not exists idx_voice_usage_days_day on voice_usage_days (day);

-- Minted Live Interactions owned by an account so `POST /voice/usage` only
-- settles real sessions once, reconciles admission spend reservations on the
-- originating UTC day, and bounds client-reported duration & spend.
create table if not exists voice_sessions (
  interaction_id text primary key,
  user_id text not null,
  day text not null,
  reserved_cost_micros integer not null default 0,
  created_at integer not null,
  settled_at integer
);

create index if not exists idx_voice_sessions_user on voice_sessions (user_id);
create index if not exists idx_voice_sessions_created on voice_sessions (created_at);
