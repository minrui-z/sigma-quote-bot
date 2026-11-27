PRAGMA foreign_keys = ON;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO settings VALUES ('archaeology_enabled','true');
CREATE TABLE locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, until_ms INTEGER NOT NULL);
CREATE TABLE posts (
 id TEXT PRIMARY KEY, author TEXT NOT NULL, text TEXT NOT NULL, url TEXT NOT NULL UNIQUE,
 published_at TEXT, image_url TEXT, kind TEXT NOT NULL CHECK(kind IN ('post','quote')),
 first_seen INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'baseline',
 message_id TEXT UNIQUE, channel_id TEXT, delivered_at INTEGER, week TEXT
);
CREATE INDEX posts_week ON posts(week,delivered_at);
CREATE TABLE scores (post_id TEXT PRIMARY KEY REFERENCES posts(id), votes INTEGER NOT NULL, synced_at INTEGER NOT NULL);
CREATE TABLE vote_runs (
 id TEXT PRIMARY KEY, week TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('live','close')),
 status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, completed_at INTEGER
);
CREATE INDEX vote_runs_pending ON vote_runs(status,kind,created_at);
CREATE TABLE vote_tasks (
 run_id TEXT NOT NULL REFERENCES vote_runs(id), post_id TEXT NOT NULL REFERENCES posts(id),
 state TEXT NOT NULL DEFAULT '{}', done INTEGER NOT NULL DEFAULT 0, votes INTEGER,
 last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(run_id,post_id)
);
CREATE TABLE vote_seen (
 run_id TEXT NOT NULL, post_id TEXT NOT NULL, emoji TEXT NOT NULL, user_id TEXT NOT NULL,
 PRIMARY KEY(run_id,post_id,emoji,user_id),
 FOREIGN KEY(run_id,post_id) REFERENCES vote_tasks(run_id,post_id)
);
CREATE TABLE weekly_results (week TEXT PRIMARY KEY, settled_at INTEGER NOT NULL, run_id TEXT NOT NULL);
CREATE TABLE featured (
 post_id TEXT PRIMARY KEY REFERENCES posts(id), week TEXT NOT NULL, votes INTEGER NOT NULL,
 selected_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
 bubble_enabled INTEGER NOT NULL DEFAULT 1, keywords_ready INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX featured_active ON featured(active,selected_at);
CREATE TABLE keywords (
 post_id TEXT NOT NULL REFERENCES featured(post_id), word TEXT NOT NULL,
 origin TEXT NOT NULL CHECK(origin IN ('auto','manual')), blocked INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(post_id,word)
);
CREATE INDEX keywords_match ON keywords(blocked,word);
CREATE TABLE chat_channels (
 channel_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, cursor TEXT,
 last_polled_at INTEGER, last_error TEXT
);
CREATE TABLE members (user_id TEXT PRIMARY KEY, xp INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE xp_events (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('chat','vote')),
 post_id TEXT, day TEXT NOT NULL, hash TEXT, at INTEGER NOT NULL, xp INTEGER NOT NULL,
 UNIQUE(user_id,kind,post_id), UNIQUE(user_id,day,hash)
);
CREATE INDEX xp_daily ON xp_events(user_id,day,kind);
CREATE INDEX xp_cooldown ON xp_events(user_id,kind,at);
CREATE TABLE tier_roles (tier INTEGER PRIMARY KEY CHECK(tier BETWEEN 0 AND 5), role_id TEXT NOT NULL UNIQUE);
CREATE TABLE outbox (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, channel_id TEXT, payload TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, next_at INTEGER NOT NULL,
 attempted_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, message_id TEXT, error TEXT,
 revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX outbox_pending ON outbox(status,next_at);
CREATE TRIGGER xp_update AFTER INSERT ON xp_events WHEN NEW.xp > 0 BEGIN
 INSERT INTO members(user_id,xp,updated_at) VALUES(NEW.user_id,NEW.xp,NEW.at)
 ON CONFLICT(user_id) DO UPDATE SET xp=xp+NEW.xp, updated_at=NEW.at;
 INSERT INTO outbox(id,kind,payload,created_at,next_at) VALUES(
 'roles:'||NEW.user_id,'roles',json_object('userId',NEW.user_id),NEW.at,NEW.at)
 ON CONFLICT(id) DO UPDATE SET status='pending', next_at=NEW.at, revision=revision+1;
END;
CREATE TABLE bubble_history (
 message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, post_id TEXT NOT NULL,
 at INTEGER NOT NULL, sent_at INTEGER
);
CREATE INDEX bubble_channel ON bubble_history(channel_id,at);
CREATE INDEX bubble_post ON bubble_history(channel_id,post_id,at);
CREATE TABLE archaeology (day TEXT PRIMARY KEY, post_id TEXT NOT NULL, cycle INTEGER NOT NULL, sent_at INTEGER);
CREATE TABLE browser_usage (day TEXT PRIMARY KEY, consumed_ms INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0);
CREATE TABLE source_checks (at INTEGER PRIMARY KEY, ok INTEGER NOT NULL, duration_ms INTEGER NOT NULL, post_count INTEGER NOT NULL, error TEXT);
CREATE TABLE interaction_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
