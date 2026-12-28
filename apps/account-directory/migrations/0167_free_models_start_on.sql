-- DAEX Free Models start on where the law lets them (`src/cloud/freeModelsConsent.ts`
-- `freeStartsOn`, the same places as sponsored cards: the US outside California).
-- `source` `answer`: the person's own yes or no (every row before this one).
-- `source` `auto`: the yes saved at their first use there, with nobody asked. It
-- holds only where these models start on; anywhere else the person is asked.
-- `source` `gpc`: the no a browser's Global Privacy Control made for a person who
-- never answered. It stops the start on every device, and they are asked at Send.
-- Additive only: apply before the Worker that reads it.
alter table cloud_free_model_consent add column source text not null default 'answer';
