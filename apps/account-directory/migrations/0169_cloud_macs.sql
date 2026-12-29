-- What a DAEX Cloud Mac's row has no room for (`src/cloud/macWaits.ts`):
-- `cloud_computers` is at 99 of D1's 100 columns. One row per Mac at most,
-- made at its first held start.
--
-- First: why a start waits. Until now a start that waited for the drive's last
-- save wrote `drive_saving` or `drive_saving@<ms>` into
-- `cloud_computers.mac_start_failed`, a column for real failures. The Worker
-- still reads those marks, so a start under way at the deploy keeps its
-- sentence, and a Worker rolled back to finds every `mac_*` column as it was.
--
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_macs (
  -- A reservation (`pending:`) takes the Mac's id at its adoption, and its row here follows it.
  computer_id text primary key references cloud_computers(instance_id) on update cascade on delete cascade,
  -- `cloud_computers.mac_state_at` of the state this wait belongs to: the wait counts only while they are the same,
  -- so a Mac that moved on (also by a Worker that doesn't know this table) never shows an old one.
  wait_since integer,
  -- Why the start waits: `drive_saving`, or NoMac's or DAEX's own reason for a held start (`queue_full`, `upkeep_starting`...). Null: no wait.
  queue_reason text,
  -- When NoMac expects the drive's save to end (ms); null when it didn't say.
  drive_saving_until integer,
  -- When DAEX gives a held start up (ms); null for a start that waits at NoMac.
  queue_expires_at integer,
  updated_at integer not null
);
