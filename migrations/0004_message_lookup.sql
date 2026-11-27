-- Plain-message reconciliation and admin message-link lookup.
CREATE INDEX IF NOT EXISTS outbox_message_lookup ON outbox(message_id) WHERE message_id IS NOT NULL;
