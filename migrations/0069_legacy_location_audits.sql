-- phase: expand
-- A legacy copy with no store SHA-256 is read once. Its SHA-256 and the object
-- revision observed by HEAD are retained, so later checks need only HEAD.
ALTER TABLE media_locations ADD COLUMN provider_etag text COLLATE "C";

-- Reserve the whole expected read before starting it. A failed read may use
-- less than reserved, which is deliberately conservative for the daily cap.
CREATE TABLE media_legacy_audit_days (
    day text COLLATE "C" PRIMARY KEY,
    reserved_bytes bigint NOT NULL DEFAULT 0
);
