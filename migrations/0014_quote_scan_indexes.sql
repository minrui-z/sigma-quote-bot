-- Keep minute polling from scanning every quiet, zero-reaction message in the
-- 90-day candidate window. Existing installations may have these audit indexes.
CREATE INDEX IF NOT EXISTS quote_candidates_expiry ON quote_candidates(original_at) WHERE manual=0;
CREATE INDEX IF NOT EXISTS quote_candidates_ready ON quote_candidates(manual DESC,discovered_at,message_id) WHERE raw_count>=4;
