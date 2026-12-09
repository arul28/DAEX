-- When a person last opened a live cloud iPhone's controls (a control view
-- link, from any computer or the phone app), in ms; null while only agents
-- used it. An agent's brain stops its phone shortly after the agent's turn
-- ends, but never a phone a person opened: this column is how a brain on one
-- computer learns that a person opened it through another.
alter table cloud_phones add column person_at integer;
