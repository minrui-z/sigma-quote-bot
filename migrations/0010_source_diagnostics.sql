-- duration_ms is the provider's billable time, not request elapsed time.
-- Only fixed stage names and numeric status/codes; never provider message bodies.
ALTER TABLE source_checks ADD COLUMN elapsed_ms INTEGER;
ALTER TABLE source_checks ADD COLUMN error_stage TEXT;
ALTER TABLE source_checks ADD COLUMN http_status INTEGER;
ALTER TABLE source_checks ADD COLUMN provider_codes TEXT;
