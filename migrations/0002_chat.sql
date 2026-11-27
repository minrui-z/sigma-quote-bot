-- Persist only message IDs while paging backwards through a backlog. Bodies are transient.
ALTER TABLE chat_channels ADD COLUMN scan_before TEXT;
ALTER TABLE chat_channels ADD COLUMN scan_complete INTEGER NOT NULL DEFAULT 1;
CREATE TABLE chat_pending (
 channel_id TEXT NOT NULL REFERENCES chat_channels(channel_id) ON DELETE CASCADE,
 message_id TEXT NOT NULL,
 PRIMARY KEY(channel_id,message_id)
);
