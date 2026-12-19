-- phase: expand
-- Durable transcript indexing (media brain item 169 §4): the hash and monotonic revision of each
-- public transcript document Media has sent to OpenVibe.Search via media.index_document.upserted.
-- One row per Media object; a read never raises an older revision and a changed transcript bumps it.
CREATE TABLE IF NOT EXISTS transcript_index_pushes (
    object_id text COLLATE "C" PRIMARY KEY,
    hash text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 1 AND revision <= 9007199254740991),
    pushed_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
