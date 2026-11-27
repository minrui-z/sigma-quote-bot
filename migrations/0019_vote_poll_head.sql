-- Completed snapshots do not participate in polling. Keep only unfinished
-- tasks in this index, ordered exactly as the next-message lookup needs.
CREATE INDEX vote_tasks_next ON vote_tasks(run_id,updated_at,message_id) WHERE done=0;
DROP INDEX vote_tasks_pending;
