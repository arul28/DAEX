-- Live brain-reported CPU/RAM snapshot and open-terminal count for the cloud
-- machine status card (`POST /cloud/instances/:id/activity`, `computerStatus.ts`).
-- Additive only: apply this migration first, then deploy the Worker.
alter table cloud_computer_activity add column open_terminals integer;
alter table cloud_computer_activity add column resources_json text;
