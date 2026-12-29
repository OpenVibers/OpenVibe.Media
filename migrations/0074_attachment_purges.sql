-- phase: expand
-- A deleted, expired or erased composer attachment whose /a/<id>/ addresses Cloudflare has not yet confirmed dropping
-- (server/attachments/purges.js). An id is written before its row and folder go and removed once Cloudflare answers
-- success to a purge sent at least an hour after it was written (a response already running when it went can be
-- stored again before that); the sweep resends the rest with backoff until Cloudflare confirms, or until the old
-- answer's max-age (one year) has run out at the edge. Written only while the purge is configured.
CREATE TABLE IF NOT EXISTS media_attachment_purges (
    attachment_id text COLLATE "C" PRIMARY KEY,
    created_ms    bigint NOT NULL,
    next_ms       bigint NOT NULL,
    attempts      integer NOT NULL DEFAULT 0,
    last_error    text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS media_attachment_purges_due ON media_attachment_purges (next_ms);
