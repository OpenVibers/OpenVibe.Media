-- phase: expand
-- Durable transcript indexing (media brain item 169 §4): the hash and monotonic revision of each
-- public transcript document Media has sent to OpenVibe.Search via media.index_document.upserted,
-- and whether the last thing sent was a tombstone (media.index_document.deleted) because the
-- transcript stopped being public (made link-only, people, private, hidden or deleted).
-- One row per Media object; the revision only grows, with every document and every tombstone.
CREATE TABLE IF NOT EXISTS transcript_index_pushes (
    object_id text COLLATE "C" PRIMARY KEY,
    hash text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 0 AND revision <= 9007199254740991),
    deleted smallint NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    pushed_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS transcript_index_pushes_live ON transcript_index_pushes (object_id) WHERE deleted = 0;
