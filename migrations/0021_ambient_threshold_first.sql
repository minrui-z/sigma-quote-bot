-- Keep the existing counter and receipts while changing how the next receipt
-- is processed. The LIMIT is calculated before SQLite opens the quote pool.
DROP TRIGGER ambient_message_count;
CREATE TRIGGER ambient_message_count AFTER INSERT ON ambient_messages
WHEN EXISTS(SELECT 1 FROM settings WHERE key='ambient_enabled' AND value='true')
 AND EXISTS(SELECT 1 FROM chat_channels WHERE channel_id=NEW.channel_id AND enabled=1)
 AND EXISTS(SELECT 1 FROM ambient_state WHERE id=1 AND NEW.at>=enabled_at)
BEGIN
 UPDATE ambient_state SET count=count+1 WHERE id=1;
 INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
  SELECT 'ambient:'||NEW.message_id,'ambient',NEW.channel_id,json_object('postId',p.id),NEW.at,NEW.at
  FROM posts p JOIN quote_sources q ON q.post_id=p.id
  WHERE p.status<>'excluded' AND q.media_missing=0
  ORDER BY RANDOM()
  LIMIT (SELECT CASE
   WHEN count<next_threshold THEN 0
   WHEN EXISTS(SELECT 1 FROM outbox reply WHERE reply.kind IN ('mention','bubble')
    AND reply.channel_id=NEW.channel_id AND json_extract(reply.payload,'$.replyTo')=NEW.message_id
    AND reply.status<>'cancelled') THEN 0
   ELSE 1 END FROM ambient_state WHERE id=1);
 UPDATE ambient_state SET count=0,next_threshold=5+abs(random()%11)
  WHERE id=1 AND count>=next_threshold;
END;
