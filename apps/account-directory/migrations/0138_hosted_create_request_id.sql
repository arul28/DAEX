alter table daex_hosted_repos add column create_request_id text;
create unique index if not exists daex_hosted_repos_create_request
  on daex_hosted_repos(user_id, create_request_id) where create_request_id is not null;
