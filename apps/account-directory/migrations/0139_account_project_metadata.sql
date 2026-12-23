-- Keep repository coordinates separate from the label chosen by the owner.
alter table account_projects add column display_name text;
alter table account_projects add column display_name_updated_at integer;
alter table account_projects add column icon_data_url text;
alter table account_projects add column icon_source text check (icon_source in ('detected', 'custom', 'none'));
alter table account_projects add column icon_updated_at integer;
