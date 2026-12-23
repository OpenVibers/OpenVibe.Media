-- phase: expand
-- Origin reads of native objects per UTC hour (server/objects/origin-reads.js): GET /o/:id reads that a copy other
-- than the R2 hot copy served (a hot-cache miss), and the bytes asked of that origin. One row per object, hour and
-- provider; nothing about who read (no address, hash, agent or session). Kept 8 days; the tiering sweep reads 7.
CREATE TABLE IF NOT EXISTS media_object_origin_hourly (
    object_id text COLLATE "C" NOT NULL,
    hour      text COLLATE "C" NOT NULL,
    provider  text COLLATE "C" NOT NULL,
    misses    bigint NOT NULL DEFAULT 0,
    bytes     bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (object_id, hour, provider)
);
CREATE INDEX IF NOT EXISTS media_object_origin_hourly_hour ON media_object_origin_hourly (hour);
