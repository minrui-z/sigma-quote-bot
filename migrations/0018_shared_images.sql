-- All four image-producing features share successful individual-image history.
-- Only identifiers and content fingerprints are stored, never files or CDN URLs.
CREATE TABLE shared_image_deliveries (
 message_id TEXT NOT NULL,
 position INTEGER NOT NULL CHECK(position>=0),
 job_id TEXT NOT NULL,
 image_key TEXT NOT NULL,
 sent_at INTEGER NOT NULL,
 PRIMARY KEY(message_id,position)
);
CREATE INDEX shared_image_deliveries_recent
 ON shared_image_deliveries(sent_at DESC,message_id DESC,position DESC);
CREATE VIEW shared_recent_images AS
 SELECT image_key FROM shared_image_deliveries
 ORDER BY sent_at DESC,message_id DESC,position DESC LIMIT 7;
CREATE TABLE shared_image_claims (
 image_key TEXT PRIMARY KEY,
 job_id TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE INDEX shared_image_claims_job ON shared_image_claims(job_id);
-- Settings, withdrawal, cutover and the dispatcher all cancel jobs. Release
-- definite cancellations centrally; pending/uncertain sends keep their claims.
CREATE TRIGGER shared_image_cancelled_claims AFTER UPDATE OF status ON outbox
WHEN NEW.status IN ('cancelled','suppressed')
BEGIN
 DELETE FROM shared_image_claims WHERE job_id=NEW.id;
END;
CREATE TRIGGER shared_image_deleted_claims AFTER DELETE ON outbox
BEGIN
 DELETE FROM shared_image_claims WHERE job_id=OLD.id;
END;

-- Existing successful multipart deliveries inherit the original feature. A text
-- message contributes zero entries, so it cannot push an image out of the window.
WITH source_jobs AS (
 SELECT o.id,o.message_id,o.attempted_at,o.created_at,
   CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END AS payload
 FROM outbox o LEFT JOIN outbox parent
   ON parent.id=json_extract(CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END,'$.parentJobId')
 WHERE o.status='sent' AND o.message_id IS NOT NULL
   AND (o.kind IN ('image_draw','ambient','mention','daily')
     OR (o.kind='quote_part' AND parent.kind IN ('image_draw','ambient','mention','daily')))
), images AS (
 SELECT o.id AS job_id,o.message_id,CAST(j.key AS INTEGER) AS position,
   COALESCE(pm.sent_at,o.attempted_at,o.created_at) AS sent_at,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.sha256') END AS sha256
 FROM source_jobs o LEFT JOIN post_messages pm ON pm.message_id=o.message_id
 CROSS JOIN json_each(CASE WHEN json_type(o.payload,'$.attachmentManifest')='array'
   THEN json_extract(o.payload,'$.attachmentManifest') ELSE '[]' END) j
)
INSERT OR IGNORE INTO shared_image_deliveries(message_id,position,job_id,image_key,sent_at)
 SELECT message_id,position,job_id,'sha256:'||sha256,sent_at FROM images
 WHERE typeof(sha256)='text' AND length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*';

-- Ambiguous old sends may already be visible. Keep their image reserved until
-- normal reconciliation succeeds or definitively cancels that specific job.
WITH source_jobs AS (
 SELECT o.id,o.created_at,CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END AS payload
 FROM outbox o LEFT JOIN outbox parent
   ON parent.id=json_extract(CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END,'$.parentJobId')
 WHERE o.status IN ('sending','uncertain')
   AND (o.kind IN ('image_draw','ambient','mention','daily')
     OR (o.kind='quote_part' AND parent.kind IN ('image_draw','ambient','mention','daily')))
), images AS (
 SELECT o.id AS job_id,o.created_at,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.sha256') END AS sha256
 FROM source_jobs o CROSS JOIN json_each(CASE WHEN json_type(o.payload,'$.attachmentManifest')='array'
   THEN json_extract(o.payload,'$.attachmentManifest') ELSE '[]' END) j
)
INSERT OR IGNORE INTO shared_image_claims(image_key,job_id,created_at)
 SELECT 'sha256:'||sha256,job_id,created_at FROM images
 WHERE typeof(sha256)='text' AND length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'
 ORDER BY created_at,job_id;
