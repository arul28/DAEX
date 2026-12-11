-- Ring-gated signed JS layer offers for Traffic Cop (app-agnostic).
--
-- layer_offer_json is the unsigned delivery envelope of one ring pin: where the
-- signed layer-release.json and its .sig live, plus version, tag, seq,
-- shellCompat and kind. Clients always verify the Ed25519 signature and the
-- shell compatibility themselves. The Worker serves it only to an explicitly
-- assigned non-default ring, never to `default`, signed-out callers or the
-- GitHub fallback, and never while a halt or revocation applies.
--
-- auto_layer_offer = 1 marks a ring pin that the release pipeline may update
-- with each new release's layer offer (`rollout-rings.mjs set-layer-offer
-- --only-if-auto`). It is never set on `default`.
--
-- Additive only: apply this migration before deploying the Worker that reads it.

alter table update_rings add column layer_offer_json text;
alter table update_rings add column auto_layer_offer integer not null default 0;
