-- Discover work from the small list of enabled channels. Updating a scan
-- checkpoint then writes only its row, without reordering a separate index.
CREATE INDEX chat_channels_enabled ON chat_channels(enabled,channel_id) WHERE enabled=1;
DROP INDEX quote_scan_due;
