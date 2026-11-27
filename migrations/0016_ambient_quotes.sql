-- A shared server-wide counter. Message receipts and the resulting quote job
-- commit together, even when separate channels are polled concurrently.
INSERT OR IGNORE INTO settings(key,value) VALUES ('ambient_enabled','false');
CREATE TABLE ambient_state (
 id INTEGER PRIMARY KEY CHECK(id=1),
 count INTEGER NOT NULL DEFAULT 0 CHECK(count>=0),
 next_threshold INTEGER NOT NULL CHECK(next_threshold BETWEEN 5 AND 15),
 enabled_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO ambient_state(id,count,next_threshold,enabled_at) VALUES(1,0,5+abs(random()%11),0);
CREATE TABLE ambient_messages (
 message_id TEXT PRIMARY KEY,
 channel_id TEXT NOT NULL,
 at INTEGER NOT NULL
);
CREATE INDEX ambient_messages_at ON ambient_messages(at);
CREATE TRIGGER ambient_message_count AFTER INSERT ON ambient_messages
WHEN EXISTS(SELECT 1 FROM settings WHERE key='ambient_enabled' AND value='true')
 AND EXISTS(SELECT 1 FROM chat_channels WHERE channel_id=NEW.channel_id AND enabled=1)
 AND EXISTS(SELECT 1 FROM ambient_state WHERE id=1 AND NEW.at>=enabled_at)
BEGIN
 UPDATE ambient_state SET count=count+1 WHERE id=1;
 INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
  SELECT 'ambient:'||NEW.message_id,'ambient',NEW.channel_id,json_object('postId',p.id),NEW.at,NEW.at
  FROM posts p JOIN quote_sources q ON q.post_id=p.id CROSS JOIN ambient_state a
  WHERE a.id=1 AND a.count>=a.next_threshold AND p.status<>'excluded' AND q.media_missing=0
   AND NOT EXISTS(SELECT 1 FROM outbox reply WHERE reply.kind IN ('mention','bubble')
    AND reply.channel_id=NEW.channel_id AND json_extract(reply.payload,'$.replyTo')=NEW.message_id
    AND reply.status<>'cancelled')
  ORDER BY RANDOM() LIMIT 1;
 UPDATE ambient_state SET count=0,next_threshold=5+abs(random()%11)
  WHERE id=1 AND count>=next_threshold;
END;
