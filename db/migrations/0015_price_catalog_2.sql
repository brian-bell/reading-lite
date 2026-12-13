-- Price catalog 2 (src/modules/paid-pricing): GPT-5.6 Sol at its list price and
-- Claude Sonnet 5.5 cache reads at theirs.
--
-- The spend guard admits only quotes made from the policy row's catalog
-- version. Until the upload that follows this migration, the Worker being
-- replaced still quotes catalog 1, so its paid work is refused and deferred,
-- as under the paid-work switch; nothing fails or is charged. A fresh database
-- has no policy row yet, and founder bootstrap writes the current version.
--
-- policy_version moves like any other policy edit, so an operator change
-- planned against the old row is refused.
UPDATE system_policy
SET catalog_version = 2,
    policy_version = policy_version + 1,
    updated_at = now()
WHERE id = 1 AND catalog_version = 1;
