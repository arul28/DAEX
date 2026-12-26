-- One extension attempt per provider deadline. Existing and older Workers
-- leave this null until a ready session first needs more time.
alter table cloud_mac_sessions add column extend_deadline_at integer;
