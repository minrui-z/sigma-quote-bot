-- A failed media preflight may release only the draw receipt it owns. Capturing
-- the previous value also allows a failed new cycle to restore an earlier one.
ALTER TABLE draw_history ADD COLUMN receipt_id TEXT;
ALTER TABLE draw_responses ADD COLUMN previous_cycle INTEGER;
ALTER TABLE draw_responses ADD COLUMN previous_drawn_at INTEGER;
ALTER TABLE draw_responses ADD COLUMN previous_receipt_id TEXT;
DROP TRIGGER draw_response_cycle;
CREATE TRIGGER draw_response_cycle AFTER INSERT ON draw_responses BEGIN
 UPDATE draw_responses SET
  previous_cycle=(SELECT cycle FROM draw_history WHERE post_id=NEW.post_id),
  previous_drawn_at=(SELECT drawn_at FROM draw_history WHERE post_id=NEW.post_id),
  previous_receipt_id=(SELECT receipt_id FROM draw_history WHERE post_id=NEW.post_id)
 WHERE interaction_id=NEW.interaction_id;
 INSERT INTO draw_history(post_id,cycle,drawn_at,receipt_id)
  VALUES(NEW.post_id,NEW.cycle,NEW.requested_at,NEW.interaction_id)
 ON CONFLICT(post_id) DO UPDATE SET cycle=excluded.cycle,drawn_at=excluded.drawn_at,receipt_id=excluded.receipt_id;
END;
