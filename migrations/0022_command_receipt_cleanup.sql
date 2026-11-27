-- Expired interaction IDs matter only when commands are arriving. The first
-- new receipt after the deadline performs the sweep in its insert transaction.
CREATE TABLE interaction_receipt_cleanup (
  id INTEGER PRIMARY KEY CHECK (id=1),
  next_at INTEGER NOT NULL
);
INSERT INTO interaction_receipt_cleanup(id,next_at) VALUES (1,0);
CREATE TRIGGER interaction_receipt_sweep AFTER INSERT ON interaction_receipts
WHEN NEW.received_at >= (SELECT next_at FROM interaction_receipt_cleanup WHERE id=1)
BEGIN
  DELETE FROM interaction_receipts WHERE received_at < NEW.received_at - 86400000;
  UPDATE interaction_receipt_cleanup SET next_at=NEW.received_at + 3600000 WHERE id=1;
END;
