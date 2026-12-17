-- phase: expand
-- Timeline-created clips stay private and follow the fenced timeline job instead of the legacy cutter.
ALTER TABLE clips ADD COLUMN utc_clip boolean NOT NULL DEFAULT false;
ALTER TABLE clips ADD CONSTRAINT clips_utc_private
    CHECK (NOT utc_clip OR (visibility IS NOT DISTINCT FROM 'private' AND is_public IS NOT DISTINCT FROM 0));

-- An immutable acceptance receipt survives deletion; the same key never creates a second clip.
CREATE TABLE media_utc_clips (
    scope_key text COLLATE "C" PRIMARY KEY,
    request_hash text COLLATE "C" NOT NULL,
    app_id text COLLATE "C" NOT NULL,
    object_id text COLLATE "C" NOT NULL,
    principal jsonb NOT NULL,
    axis text COLLATE "C" NOT NULL CHECK (axis IN ('utc', 'elapsed')),
    from_ms bigint NOT NULL CHECK (axis = 'utc' OR from_ms >= 0),
    to_ms bigint NOT NULL CHECK (to_ms > from_ms),
    source jsonb NOT NULL,
    clip_id bigint UNIQUE REFERENCES clips(id) ON DELETE SET NULL,
    clip_object_id text COLLATE "C" NOT NULL UNIQUE,
    job_id text COLLATE "C" NOT NULL UNIQUE,
    accepted jsonb NOT NULL,
    actual_from_ms bigint,
    actual_to_ms bigint,
    CHECK ((actual_from_ms IS NULL AND actual_to_ms IS NULL)
        OR (actual_from_ms IS NOT NULL AND actual_to_ms IS NOT NULL
            AND actual_from_ms >= from_ms AND actual_to_ms <= to_ms AND actual_from_ms < actual_to_ms))
);
