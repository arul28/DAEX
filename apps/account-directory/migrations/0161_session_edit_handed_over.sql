-- A delete that both computers of a size change have to do, on the row of the old
-- one: the instance id of the new one, which got it too. When the old computer
-- closes later, its other edits go to the new one, and this one does not go a
-- second time (`handOverEditsStatements` in `src/cloud/store.ts`).
-- Additive only: a Worker from before it never reads it.
alter table cloud_session_edits add column handed_to text;

-- The chat a subagent was deleted with, on the row it took along when it moved to
-- another computer alone (`movePendingEditsStatements` in `src/cloud/sessionEditRows.ts`):
-- a delete of its own there, which the undo of that chat's delete still takes back.
alter table cloud_session_edits add column undo_with text;
