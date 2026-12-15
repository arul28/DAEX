-- Whether an agent has run on a computer: 1 or 0 from builds that say, null
-- from older ones. Sent on the machine heartbeat (`chatStarted`), sticky once
-- 1. Read only by the getting-started emails (lifecycleEmail/campaigns.ts and
-- welcomeEmail.ts), so they never tell an active desktop person to send a
-- first prompt: desktop chats never reach this server otherwise.
alter table machines add column chat_started integer;
