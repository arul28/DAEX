-- Accounts deleted before the deletion (`accountDeletion.ts`) covered all of
-- this: an owner alert's key, an abuse event's details and the DAEX Cloud Mac's
-- sessions still named the account ID, and its testers list the email too. The
-- deleted `cloud_accounts` rows say which IDs those are.
-- Data only, and safe to run again. Apply before the Worker.

-- An alert's key names its own account.
update or replace cloud_owner_alerts
set alert_key = replace(alert_key, (select a.user_id from cloud_accounts a where a.deleted_at is not null and instr(cloud_owner_alerts.alert_key, a.user_id)), user_id)
where user_id glob 'deleted:*'
  and exists (select 1 from cloud_accounts a where a.deleted_at is not null and instr(cloud_owner_alerts.alert_key, a.user_id));

-- A card used on two accounts: the event is one account's and names the other,
-- whose hash SQL can't work out. This goes first, so only an event's own
-- account is left for the next statement.
update cloud_abuse_events
set detail_json = replace(detail_json, json_extract(detail_json, '$."Account that holds the card"'), '(deleted)')
where kind = 'card_reused'
  and json_extract(detail_json, '$."Account that holds the card"') in (select user_id from cloud_accounts where deleted_at is not null);

update cloud_abuse_events
set detail_json = replace(detail_json, (select a.user_id from cloud_accounts a where a.deleted_at is not null and instr(cloud_abuse_events.detail_json, a.user_id)), user_id)
where user_id glob 'deleted:*'
  and exists (select 1 from cloud_accounts a where a.deleted_at is not null and instr(cloud_abuse_events.detail_json, a.user_id));

-- A Mac's sessions stay for the cost report, under the hash its computer has.
-- A computer without one yet is left to the deletion still running.
update cloud_mac_sessions
set user_id = (select c.user_id from cloud_computers c where c.instance_id = cloud_mac_sessions.instance_id)
where user_id in (select user_id from cloud_accounts where deleted_at is not null)
  and exists (select 1 from cloud_computers c where c.instance_id = cloud_mac_sessions.instance_id and c.user_id glob 'deleted:*');

delete from cloud_mac_testers where user_id in (select user_id from cloud_accounts where deleted_at is not null);
