-- Defaults for a new Discord quote database. Re-running setup preserves
-- the original collection cutoff, administrative settings and all content.
INSERT OR IGNORE INTO settings(key, value) VALUES
  ('content_mode', 'discord_quotes_v1'),
  ('quote_cutover_at', CAST(unixepoch() * 1000 AS TEXT)),
  ('quote_enabled', 'true'),
  ('maintenance_mode', 'false');
