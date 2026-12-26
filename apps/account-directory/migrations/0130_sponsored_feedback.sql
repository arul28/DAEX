-- A person's thumbs up or down on a kept card (src/cloud/gravity.ts
-- `handleFeedback`), forwarded to Gravity's `/ad-feedback`. `feedback`:
-- `thumbs_up` or `thumbs_down`, set once per card (one reaction per ad), null
-- until then. `session_chat_id`: the chat whose Gravity session the card was
-- asked under, when it isn't the row's own `chat_id` (a routed or sidebar
-- card, kept under its lane's chat); null: `chat_id`. Gone with the row after
-- a day. Additive only: apply before the Worker that reads it.
alter table cloud_sponsored_turns add column feedback text;
alter table cloud_sponsored_turns add column session_chat_id text;
