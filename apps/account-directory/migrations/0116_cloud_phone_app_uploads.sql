-- New Simulator apps an account uploaded as cloud iPhone builds with no
-- runner (`build.app_upload`, src/cloud/phoneRevylBuild.ts `routeAppUpload`),
-- one row per app (its content digest) per UTC day. Each new app stays a build
-- in Revyl's storage, so an account uploads at most `APP_UPLOADS_PER_DAY`
-- different apps a day; the same app sent again that day (a retry, a second
-- machine) counts once, and an app found by its contents (`build.app_version`)
-- never counts. The account's earlier days are deleted with its next upload.
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_phone_app_uploads (
  user_id text not null,
  day text not null,
  digest text not null,
  primary key (user_id, day, digest)
);
