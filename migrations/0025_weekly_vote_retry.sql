-- A weekly snapshot can wait for a Discord route longer than one cron tick.
-- Keep its real last-update timestamp and its earliest retry independent.
ALTER TABLE vote_tasks ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
