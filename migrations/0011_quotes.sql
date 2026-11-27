-- Discord quotes reuse posts, votes, XP and hall history. Candidate rows contain
-- identifiers and pagination state only; uncollected chat text is never saved.
CREATE TABLE quote_sources (
 post_id TEXT PRIMARY KEY REFERENCES posts(id), guild_id TEXT NOT NULL,
 channel_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
 author_id TEXT NOT NULL, author_name TEXT NOT NULL,
 original_at INTEGER NOT NULL, collected_at INTEGER NOT NULL,
 historical INTEGER NOT NULL, baseline_complete INTEGER NOT NULL DEFAULT 0,
 media_missing INTEGER NOT NULL DEFAULT 0, media_retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX quote_sources_collected ON quote_sources(collected_at,post_id);
CREATE TABLE quote_media (
 post_id TEXT NOT NULL REFERENCES posts(id), attachment_id TEXT NOT NULL,
 filename TEXT NOT NULL, content_type TEXT, size INTEGER, position INTEGER NOT NULL,
 PRIMARY KEY(post_id,attachment_id)
);
CREATE TABLE quote_scan_channels (
 channel_id TEXT PRIMARY KEY REFERENCES chat_channels(channel_id),
 round INTEGER NOT NULL DEFAULT 0, upper_id TEXT, before_id TEXT,
 cutoff_at INTEGER, round_started_at INTEGER, last_complete_at INTEGER,
 last_polled_at INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
 failure_count INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE INDEX quote_scan_due ON quote_scan_channels(retry_at,last_polled_at);
CREATE TABLE quote_candidates (
 message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
 original_at INTEGER NOT NULL, discovered_at INTEGER NOT NULL,
 observed_at INTEGER NOT NULL, manual INTEGER NOT NULL DEFAULT 0,
 raw_count INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT '{}', retry_at INTEGER NOT NULL DEFAULT 0,
 failure_count INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE INDEX quote_candidates_due ON quote_candidates(retry_at,raw_count,discovered_at);
CREATE TABLE quote_candidate_seen (
 message_id TEXT NOT NULL REFERENCES quote_candidates(message_id) ON DELETE CASCADE,
 emoji TEXT NOT NULL, user_id TEXT NOT NULL,
 PRIMARY KEY(message_id,emoji,user_id)
);

-- Source messages may be months old. Their first collection determines the
-- competition week, while legacy Threads copies retain their original policy.
DROP TRIGGER post_message_first_appearance;
CREATE TRIGGER post_message_first_appearance AFTER INSERT ON post_messages
WHEN NEW.post_id NOT LIKE 'discord:%' AND EXISTS(
 SELECT 1 FROM posts WHERE id=NEW.post_id AND (delivered_at IS NULL OR NEW.sent_at<delivered_at)
) BEGIN
 UPDATE posts SET delivered_at=NEW.sent_at,
  week=date(NEW.sent_at/1000,'unixepoch','+8 hours','-6 days','weekday 1')
 WHERE id=NEW.post_id;
END;
