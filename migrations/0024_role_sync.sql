-- Ordinary XP updates have no effect on a member's Discord role. Keep the
-- permanent XP total and queue the first grant or a tier crossing atomically.
DROP TRIGGER xp_update;
CREATE TRIGGER xp_update AFTER INSERT ON xp_events WHEN NEW.xp > 0 BEGIN
 INSERT INTO members(user_id,xp,updated_at) VALUES(NEW.user_id,NEW.xp,NEW.at)
 ON CONFLICT(user_id) DO UPDATE SET xp=xp+NEW.xp, updated_at=NEW.at;
 INSERT INTO outbox(id,kind,payload,created_at,next_at)
 SELECT 'roles:'||user_id,'roles',json_object('userId',user_id),NEW.at,NEW.at
 FROM members WHERE user_id=NEW.user_id
 -- Compare the previous balance to the floor of the new tier. The first
 -- role starts at 1 XP, then 25 * level * (level - 1) for each later tier.
 AND xp-NEW.xp < CASE WHEN xp>=9500 THEN 9500 WHEN xp>=3300 THEN 3300
   WHEN xp>=1400 THEN 1400 WHEN xp>=500 THEN 500 WHEN xp>=150 THEN 150 ELSE 1 END
 ON CONFLICT(id) DO UPDATE SET status='pending',next_at=NEW.at,error=NULL,
   attempts=0,revision=outbox.revision+1;
END;

-- Completed role jobs double as a sparse audit queue. A missing legacy job
-- is due for verification; existing retries and their deadlines are untouched.
INSERT OR IGNORE INTO outbox(id,kind,payload,status,created_at,next_at)
 SELECT 'roles:'||user_id,'roles',json_object('userId',user_id),'sent',updated_at,0
 FROM members WHERE xp>0;
CREATE INDEX role_audits_due ON outbox(next_at,id) WHERE kind='roles' AND status='sent';
