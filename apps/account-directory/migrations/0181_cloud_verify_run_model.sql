-- DAEX Verify: the model a review ran with, as its computer resolved it. The
-- settings can change after the review, so the review keeps its own. Additive
-- only: apply before the Worker that writes it.
alter table cloud_verify_runs add column model_id text;
