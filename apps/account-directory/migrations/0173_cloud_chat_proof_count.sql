-- NULL until the first new picture seeds the counter from the copy's R2 inventory.
-- Includes in-flight creates so parallel helpers can't both take the last slot.
alter table cloud_chat_copies add column proof_count integer;
