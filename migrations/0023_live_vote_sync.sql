-- One live polling row per Discord appearance. Weekly closing snapshots still
-- use vote_tasks / vote_seen, including their seven-day retention policy.
CREATE TABLE live_vote_messages (
 message_id TEXT PRIMARY KEY REFERENCES post_messages(message_id) ON DELETE CASCADE,
 post_id TEXT NOT NULL,
 enrolled_after INTEGER NOT NULL DEFAULT 0,
 completed_cycle INTEGER NOT NULL DEFAULT 0,
 votes INTEGER,
 scan_cycle INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT '{}',
 touched_at INTEGER NOT NULL DEFAULT 0,
 revision TEXT NOT NULL DEFAULT '',
 last_error TEXT,
 first_failed_at INTEGER,
 retry_at INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX live_vote_due ON live_vote_messages(completed_cycle,touched_at,message_id) WHERE last_error IS NULL;
CREATE INDEX live_vote_retry ON live_vote_messages(retry_at,message_id) WHERE last_error IS NOT NULL;
CREATE INDEX live_vote_post ON live_vote_messages(post_id);
-- Only scans that span calls or encounter an error need disk-backed voters.
CREATE TABLE live_vote_seen (
 message_id TEXT NOT NULL REFERENCES live_vote_messages(message_id) ON DELETE CASCADE,
 cycle INTEGER NOT NULL, emoji TEXT NOT NULL, user_id TEXT NOT NULL,
 PRIMARY KEY(message_id,cycle,emoji,user_id)
) WITHOUT ROWID;

-- Adopt the active v2 snapshot under the deployment's vote-task lease. The
-- new header has the same cutoff. All existing scores and XP receipts survive.
INSERT INTO vote_runs(id,week,kind,status,created_at)
 SELECT 'live:v3:'||substr(id,9),week,'live','pending',created_at
 FROM vote_runs WHERE kind='live' AND status='pending' AND id GLOB 'live:v2:*'
 ORDER BY created_at DESC,id LIMIT 1;

WITH active AS (
 SELECT 'live:v2:'||substr(id,9) AS old_id,created_at AS cycle FROM vote_runs
 WHERE kind='live' AND status='pending' AND id GLOB 'live:v3:*' LIMIT 1
)
INSERT INTO live_vote_messages(message_id,post_id,enrolled_after,completed_cycle,votes,
 scan_cycle,state,touched_at,last_error,first_failed_at,retry_at,failures)
 SELECT m.message_id,m.post_id,
 CASE WHEN t.message_id IS NULL THEN COALESCE(a.cycle,0) ELSE 0 END,
 CASE WHEN t.message_id IS NULL OR t.done=1 THEN COALESCE(a.cycle,0) ELSE 0 END,
 t.votes,
 CASE WHEN t.done=0 AND t.state<>'{}' THEN a.cycle ELSE 0 END,
 CASE WHEN t.done=0 THEN t.state ELSE '{}' END,COALESCE(t.updated_at,0),
 CASE WHEN t.done=0 THEN t.last_error END,
 CASE WHEN t.done=0 AND t.last_error IS NOT NULL THEN t.updated_at END,
 0,CASE WHEN t.done=0 AND t.last_error IS NOT NULL THEN 1 ELSE 0 END
 FROM post_messages m JOIN posts p ON p.id=m.post_id LEFT JOIN active a ON 1=1
 LEFT JOIN vote_tasks t ON t.run_id=a.old_id AND t.message_id=m.message_id
 WHERE p.status<>'excluded';

INSERT INTO live_vote_seen(message_id,cycle,emoji,user_id)
 SELECT l.message_id,l.scan_cycle,v.emoji,v.user_id
 FROM vote_runs r JOIN vote_seen v ON v.run_id='live:v2:'||substr(r.id,9)
 JOIN live_vote_messages l ON l.message_id=v.message_id AND l.scan_cycle=r.created_at
 WHERE r.kind='live' AND r.status='pending' AND r.id GLOB 'live:v3:*';

UPDATE vote_runs SET status='superseded' WHERE id IN (
 SELECT 'live:v2:'||substr(id,9) FROM vote_runs WHERE kind='live' AND status='pending' AND id GLOB 'live:v3:*'
);

CREATE TRIGGER live_vote_enroll AFTER INSERT ON post_messages
WHEN EXISTS(SELECT 1 FROM posts WHERE id=NEW.post_id AND status<>'excluded')
BEGIN
 INSERT INTO live_vote_messages(message_id,post_id,enrolled_after,completed_cycle)
 SELECT NEW.message_id,NEW.post_id,cutoff,cutoff FROM
 (SELECT COALESCE(MAX(created_at),0) AS cutoff FROM vote_runs WHERE kind='live' AND status='pending' AND id GLOB 'live:v3:*');
END;
CREATE TRIGGER live_vote_withdraw AFTER UPDATE OF status ON posts
WHEN NEW.status='excluded' AND OLD.status<>'excluded' BEGIN
 DELETE FROM live_vote_messages WHERE post_id=NEW.id;
END;
CREATE TRIGGER live_vote_restore AFTER UPDATE OF status ON posts
WHEN NEW.status<>'excluded' AND OLD.status='excluded' BEGIN
 INSERT INTO live_vote_messages(message_id,post_id,enrolled_after,completed_cycle)
 SELECT m.message_id,m.post_id,cutoff,cutoff FROM post_messages m CROSS JOIN
 (SELECT COALESCE(MAX(created_at),0) AS cutoff FROM vote_runs WHERE kind='live' AND status='pending' AND id GLOB 'live:v3:*')
 WHERE m.post_id=NEW.id;
END;
