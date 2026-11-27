-- The collection threshold is now two human emoji reactions. Keep the ready
-- partial index aligned with the collector predicate; quiet messages stay out.
DROP INDEX quote_candidates_ready;
CREATE INDEX quote_candidates_ready ON quote_candidates(manual DESC,discovered_at,message_id) WHERE raw_count>=2;
