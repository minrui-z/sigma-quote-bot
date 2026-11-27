-- Retirement preserves snapshots/keywords, unlike explicit withdrawal.
ALTER TABLE featured ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
UPDATE featured SET active=0,retired=1 WHERE active=1 AND NOT EXISTS(
 SELECT 1 FROM weekly_winners w WHERE w.post_id=featured.post_id);
UPDATE featured SET active=0,retired=1 WHERE active=1 AND post_id NOT IN (
 SELECT post_id FROM featured WHERE active=1 ORDER BY week DESC,selected_at DESC,post_id LIMIT 20);
CREATE TRIGGER hall_cap_insert AFTER INSERT ON featured WHEN NEW.active=1 BEGIN
 UPDATE featured SET active=0,retired=1 WHERE active=1 AND post_id NOT IN (
  SELECT post_id FROM featured WHERE active=1 ORDER BY week DESC,selected_at DESC,post_id LIMIT 20);
END;
CREATE TRIGGER hall_cap_update AFTER UPDATE OF active ON featured WHEN NEW.active=1 BEGIN
 UPDATE featured SET active=0,retired=1 WHERE active=1 AND post_id NOT IN (
  SELECT post_id FROM featured WHERE active=1 ORDER BY week DESC,selected_at DESC,post_id LIMIT 20);
END;
