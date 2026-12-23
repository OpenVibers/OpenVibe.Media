-- phase: expand
-- A private item's old picture addresses that Cloudflare has not yet confirmed dropping (server/thumbnails/
-- private-pictures.js). A name is written before its purge is sent and removed once Cloudflare answers success; the
-- sweep resends the rest with backoff until Cloudflare confirms, or until the old public answer's max-age (7 days)
-- has run out at the edge and nothing is left to purge. Written only while the purge is configured.
CREATE TABLE IF NOT EXISTS media_picture_purges (
    name        text COLLATE "C" PRIMARY KEY,
    created_ms  bigint NOT NULL,
    next_ms     bigint NOT NULL,
    attempts    integer NOT NULL DEFAULT 0,
    last_error  text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS media_picture_purges_due ON media_picture_purges (next_ms);
