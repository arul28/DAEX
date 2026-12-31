-- Persists whether the viewer's real client request came from a pure VPS/cloud/hosting ASN so
-- Free Models inference (`free_model_turn`) enforces the same unverified cap as Gravity Ads.
alter table cloud_free_model_viewers add column datacenter integer not null default 0;
-- Persists detected same-network referral pairs so unverified holds survive 7-day signup IP pruning.
alter table cloud_referrals add column same_network integer not null default 0;
