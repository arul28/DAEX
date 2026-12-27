-- Launches that a deleted computer marked `failed` though their agent had started: the setup step that still ran
-- in the background went with the computer. They finished, as `endLaunchOfComputerStatement` (src/cloud/store.ts)
-- ends one now. Until then the row stayed listed as a failure for a day, and nobody could take it away: a cancel is
-- refused after the start, and its computer is gone. 0163 belongs to another change that is not merged yet.
update cloud_launches set state = 'done', error = 'This lane was deleted.', approval_url = null, sign_in_json = null
where state = 'failed' and coalesce(kind, '') not in ('machine', 'bot', 'runner')
  and error in (
    'This launch''s DAEX Cloud computer was deleted before it finished. Retry makes a new one.',
    'This launch''s ADE Cloud computer was deleted before it finished. Retry makes a new one.')
  and (session_id is not null or exists (
    select 1 from json_each(case when json_valid(stages_json) then stages_json else '[]' end)
    where json_extract(value, '$.id') = 'agent' and json_extract(value, '$.status') in ('done', 'warning')));
