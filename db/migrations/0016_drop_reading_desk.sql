-- Drops the On your desk side table (reading-lite-kl7y.6, created by 0012).
-- Its rows go with the table; the readings they pointed at are untouched.
-- Apply it in an environment only after that environment runs the release
-- that stopped reading reading_desk. The prerequisite and the rollback limits
-- per environment are in docs/operations.md.
DROP TABLE reading_desk;
