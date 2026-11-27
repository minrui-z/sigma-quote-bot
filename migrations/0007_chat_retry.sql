-- Retry state is per channel; an unavailable channel must not pause other work.
ALTER TABLE chat_channels ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_channels ADD COLUMN failure_since INTEGER;
ALTER TABLE chat_channels ADD COLUMN next_retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_channels ADD COLUMN last_success_at INTEGER;
