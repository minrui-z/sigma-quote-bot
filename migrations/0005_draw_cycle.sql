-- Keep only the latest cycle for each post, so history grows with the library,
-- not with every draw. Settings retain the immediately preceding result.
CREATE TABLE draw_history (
  post_id TEXT PRIMARY KEY REFERENCES posts(id),
  cycle INTEGER NOT NULL CHECK(cycle >= 1),
  drawn_at INTEGER NOT NULL
);
CREATE INDEX draw_history_cycle ON draw_history(cycle);

CREATE TRIGGER draw_previous_insert AFTER INSERT ON draw_history BEGIN
  INSERT INTO settings(key,value) VALUES ('draw_last_post_id',NEW.post_id)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value;
END;
CREATE TRIGGER draw_previous_update AFTER UPDATE ON draw_history BEGIN
  INSERT INTO settings(key,value) VALUES ('draw_last_post_id',NEW.post_id)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value;
END;
