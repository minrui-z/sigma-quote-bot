ALTER TABLE posts ADD COLUMN is_ghost INTEGER NOT NULL DEFAULT 0 CHECK(is_ghost IN (0,1));
ALTER TABLE source_checks ADD COLUMN feed TEXT NOT NULL DEFAULT 'profile' CHECK(feed IN ('profile','ghost'));
CREATE INDEX source_checks_feed_at ON source_checks(feed,at DESC);
