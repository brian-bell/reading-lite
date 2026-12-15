-- Drops the On your desk side table (reading-lite-kl7y.6, created by 0012).
-- Nothing reads or writes reading_desk once the release that removed the
-- feature is live; this migration runs only after that deploy, so no running
-- Worker still reads it. Its rows go with the table.
DROP TABLE reading_desk;
