-- New Simulator apps an account uploaded as cloud iPhone builds with no
-- runner (`build.app_upload`, src/cloud/phoneRevylBuild.ts `routeAppUpload`),
-- per UTC day. Each new app stays a build in Revyl's storage, so an account
-- uploads at most `APP_UPLOADS_PER_DAY` a day; an app found by its contents
-- (`build.app_version`) never counts. An upload claims its count in one write;
-- the account's earlier days are deleted with it. Additive only: apply before
-- the Worker that reads it.
create table if not exists cloud_phone_app_uploads (
  user_id text not null,
  day text not null,
  uploads integer not null default 0,
  primary key (user_id, day)
);
