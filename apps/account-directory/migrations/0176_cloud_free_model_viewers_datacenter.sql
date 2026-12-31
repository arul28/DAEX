-- Persists whether the viewer's real client request came from a pure VPS/cloud/hosting ASN so
-- Free Models inference (`free_model_turn`) enforces the same unverified cap as Gravity Ads.
alter table cloud_free_model_viewers add column datacenter integer not null default 0;
