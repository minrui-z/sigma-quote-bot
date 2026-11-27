-- Persist document-local terms once so adding a feature does not re-segment the full archive.
ALTER TABLE featured ADD COLUMN keywords_indexed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE featured ADD COLUMN notification_queued INTEGER NOT NULL DEFAULT 0;
CREATE TABLE keyword_terms (
 post_id TEXT NOT NULL REFERENCES featured(post_id) ON DELETE CASCADE,
 word TEXT NOT NULL,
 frequency INTEGER NOT NULL CHECK(frequency > 0),
 PRIMARY KEY(post_id,word)
);
CREATE INDEX keyword_terms_word ON keyword_terms(word,post_id);
CREATE INDEX featured_unindexed ON featured(keywords_indexed,selected_at,post_id) WHERE active=1 AND keywords_indexed=0;
CREATE INDEX featured_keywords_pending ON featured(keywords_ready,selected_at,post_id) WHERE active=1 AND keywords_indexed=1 AND keywords_ready=0;
CREATE INDEX featured_notification_pending ON featured(notification_queued,selected_at,post_id) WHERE active=1 AND notification_queued=0;
UPDATE featured SET notification_queued=1 WHERE EXISTS(
 SELECT 1 FROM outbox WHERE outbox.id='weekly:'||featured.week||':'||featured.post_id
);
