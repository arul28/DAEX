-- In-app survey feedback rewards: 5 free DAEX Cloud hours per completed survey,
-- anti-abuse gated per physical computer and per account (src/cloud/surveyRewards.ts).
-- Additive only: apply this migration before deploying the Worker.

create table if not exists cloud_survey_rewards (
  survey_id text not null,
  computer_hash text not null,
  user_id text not null,
  created_at integer not null,
  primary key (survey_id, computer_hash)
);
create index if not exists idx_cloud_survey_rewards_user on cloud_survey_rewards (user_id, created_at);
create index if not exists idx_cloud_survey_rewards_computer on cloud_survey_rewards (computer_hash, created_at);
