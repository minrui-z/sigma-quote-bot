-- Persist only the expected response text and anonymous attachment digests.
-- Never store attachment bytes, signed CDN URLs, or interaction tokens.
ALTER TABLE draw_responses ADD COLUMN expected_content TEXT;
ALTER TABLE draw_responses ADD COLUMN expected_attachments TEXT;
ALTER TABLE draw_responses ADD COLUMN expected_ready INTEGER NOT NULL DEFAULT 0;
CREATE TABLE draw_response_parts (
 interaction_id TEXT NOT NULL REFERENCES draw_responses(interaction_id),
 part_index INTEGER NOT NULL CHECK(part_index>=0),
 descriptor TEXT NOT NULL,
 content TEXT NOT NULL DEFAULT '',
 manifest TEXT,
 message_id TEXT,
 status TEXT NOT NULL DEFAULT 'pending',
 PRIMARY KEY(interaction_id,part_index)
);
CREATE INDEX draw_response_parts_pending ON draw_response_parts(status,interaction_id,part_index);
