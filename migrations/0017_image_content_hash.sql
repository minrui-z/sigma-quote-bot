-- The content fingerprint identifies duplicate uploads without retaining images
-- or expiring attachment URLs. Older references remain usable until prepared.
ALTER TABLE quote_media ADD COLUMN content_sha256 TEXT
 CHECK(content_sha256 IS NULL OR (typeof(content_sha256)='text'
   AND length(content_sha256)=64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'));
CREATE INDEX quote_media_content_sha256 ON quote_media(content_sha256)
 WHERE content_sha256 IS NOT NULL;
