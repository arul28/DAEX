-- `cloud_bot_computers.unlinked_at`: when a move left this computer behind and
-- its scout went on living on another (src/cloud/moves.ts,
-- `unlinkBotStatement`). Null: the computer is its scout's.
-- The row stays, for two readers. The provider still names the scout on the
-- computer, and without a row the next read of it would link the computer
-- again (`botFactsStatement`). And once the scout and the computer are both
-- deleted, the chats saved under that computer are found through it
-- (`botComputerRelease.ts`).
-- Additive only: apply before the Worker that reads it.
alter table cloud_bot_computers add column unlinked_at integer;
