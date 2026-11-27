-- Every public appearance points to the same saved post. Never replace the
-- original delivery ID with an interaction response or a later copy.
CREATE TABLE post_messages (
 message_id TEXT PRIMARY KEY,
 post_id TEXT NOT NULL REFERENCES posts(id),
 channel_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 sent_at INTEGER NOT NULL
);
CREATE INDEX post_messages_post ON post_messages(post_id,sent_at,message_id);
CREATE INDEX post_messages_channel ON post_messages(channel_id,message_id);

CREATE TRIGGER post_message_first_appearance AFTER INSERT ON post_messages
WHEN EXISTS(SELECT 1 FROM posts WHERE id=NEW.post_id AND (delivered_at IS NULL OR NEW.sent_at<delivered_at)) BEGIN
 UPDATE posts SET delivered_at=NEW.sent_at,
  week=date(NEW.sent_at/1000,'unixepoch','+8 hours','-6 days','weekday 1')
 WHERE id=NEW.post_id;
END;

INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at)
 SELECT message_id,id,channel_id,'post',COALESCE(delivered_at,first_seen) FROM posts
 WHERE message_id IS NOT NULL AND channel_id IS NOT NULL;
INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at)
 SELECT o.message_id,p.id,o.channel_id,o.kind,COALESCE(o.attempted_at,o.created_at)
 FROM outbox o JOIN posts p ON p.id=json_extract(o.payload,'$.postId')
 WHERE o.status='sent' AND o.message_id IS NOT NULL AND o.channel_id IS NOT NULL
  AND o.kind IN ('post','weekly','daily','bubble');

CREATE TRIGGER post_original_message_insert AFTER INSERT ON posts
WHEN NEW.message_id IS NOT NULL AND NEW.channel_id IS NOT NULL BEGIN
 INSERT OR IGNORE INTO post_messages VALUES(NEW.message_id,NEW.id,NEW.channel_id,'post',COALESCE(NEW.delivered_at,NEW.first_seen));
END;
CREATE TRIGGER post_original_message_update AFTER UPDATE OF message_id,channel_id ON posts
WHEN NEW.message_id IS NOT NULL AND NEW.channel_id IS NOT NULL BEGIN
 INSERT OR IGNORE INTO post_messages VALUES(NEW.message_id,NEW.id,NEW.channel_id,'post',COALESCE(NEW.delivered_at,NEW.first_seen));
END;

-- Interaction tokens are never stored. Pending responses can be reconciled by
-- their public interaction metadata if the response or mapping write times out.
CREATE TABLE draw_responses (
 interaction_id TEXT PRIMARY KEY,
 post_id TEXT NOT NULL REFERENCES posts(id),
 channel_id TEXT NOT NULL,
 requested_at INTEGER NOT NULL,
 message_id TEXT,
 status TEXT NOT NULL DEFAULT 'pending',
 scan_before TEXT,
 retry_at INTEGER NOT NULL DEFAULT 0,
 cycle INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX draw_responses_pending ON draw_responses(status,requested_at);
CREATE TRIGGER draw_response_cycle AFTER INSERT ON draw_responses BEGIN
 INSERT INTO draw_history(post_id,cycle,drawn_at) VALUES(NEW.post_id,NEW.cycle,NEW.requested_at)
 ON CONFLICT(post_id) DO UPDATE SET cycle=excluded.cycle,drawn_at=excluded.drawn_at;
END;

-- Preserve completed scan history while widening identity to include the copy.
-- Old in-flight scans cannot safely mix their original-only snapshot with this one.
UPDATE vote_runs SET status='superseded' WHERE status='pending';
CREATE TABLE vote_tasks_new (
 run_id TEXT NOT NULL REFERENCES vote_runs(id),
 post_id TEXT NOT NULL REFERENCES posts(id),
 message_id TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT '{}', done INTEGER NOT NULL DEFAULT 0, votes INTEGER,
 last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(run_id,message_id)
);
CREATE TABLE vote_seen_new (
 run_id TEXT NOT NULL, post_id TEXT NOT NULL, message_id TEXT NOT NULL,
 emoji TEXT NOT NULL, user_id TEXT NOT NULL,
 PRIMARY KEY(run_id,message_id,emoji,user_id),
 FOREIGN KEY(run_id,message_id) REFERENCES vote_tasks_new(run_id,message_id)
);
INSERT INTO vote_tasks_new(run_id,post_id,message_id,state,done,votes,last_error,updated_at)
 SELECT t.run_id,t.post_id,p.message_id,t.state,t.done,t.votes,t.last_error,t.updated_at
 FROM vote_tasks t JOIN posts p ON p.id=t.post_id WHERE p.message_id IS NOT NULL;
INSERT INTO vote_seen_new(run_id,post_id,message_id,emoji,user_id)
 SELECT v.run_id,v.post_id,p.message_id,v.emoji,v.user_id FROM vote_seen v
 JOIN posts p ON p.id=v.post_id WHERE p.message_id IS NOT NULL;
DROP TABLE vote_seen;
DROP TABLE vote_tasks;
ALTER TABLE vote_tasks_new RENAME TO vote_tasks;
ALTER TABLE vote_seen_new RENAME TO vote_seen;
CREATE INDEX vote_tasks_post ON vote_tasks(run_id,post_id,done);
CREATE INDEX vote_tasks_pending ON vote_tasks(run_id,done,updated_at);

-- A liked post enters the hall; only a weekly winner gets a weekly announcement.
CREATE TABLE weekly_winners (
 week TEXT NOT NULL,
 post_id TEXT NOT NULL REFERENCES posts(id),
 votes INTEGER NOT NULL,
 selected_at INTEGER NOT NULL,
 notification_queued INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(week,post_id)
);
CREATE INDEX weekly_winners_pending ON weekly_winners(notification_queued,selected_at,post_id);
INSERT OR IGNORE INTO weekly_winners(week,post_id,votes,selected_at,notification_queued)
 SELECT week,post_id,votes,selected_at,notification_queued FROM featured;
