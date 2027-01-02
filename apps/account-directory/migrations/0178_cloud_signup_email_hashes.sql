-- Keyed HMAC hashes of canonical Gmail/Googlemail addresses at sign-up so disposable-Gmail
-- dot/plus/googlemail multi-account farms (e.g. Emailnator) and delete-and-recreate cycles
-- automatically receive a soft GitHub-verification hold without storing raw email PII.
create table if not exists cloud_signup_email_hashes (
  email_hash text not null,
  user_id text not null,
  signed_up_at integer not null,
  primary key (email_hash, user_id)
);
create index if not exists idx_cloud_signup_email_hashes_user on cloud_signup_email_hashes (user_id);

-- Distinguish independently detected holds ('burst', 'alias', 'gmail_dup') from inherited
-- same-IP peer holds ('ip_peer') so inherited holds never perpetuate an IP taint indefinitely.
alter table cloud_signup_burst_holds add column reason text not null default 'burst';
