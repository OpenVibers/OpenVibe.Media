-- phase: expand
-- A canonical recording remains stable; physical capture epochs and byte witnesses never masquerade as IDs.
CREATE TABLE media_utc_timelines (
    object_id text PRIMARY KEY REFERENCES media_objects(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    snapshot_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    signature text,
    notified_at timestamptz
);
CREATE TABLE media_utc_epochs (
    id text PRIMARY KEY,
    object_id text NOT NULL REFERENCES media_utc_timelines(object_id) ON DELETE CASCADE,
    source_id text NOT NULL REFERENCES media_objects(id) ON DELETE CASCADE,
    vod_id bigint NOT NULL,
    file_key text NOT NULL,
    capture_generation text NOT NULL,
    first_tick bigint NOT NULL CHECK (first_tick >= 0),
    timescale bigint NOT NULL CHECK (timescale > 0),
    elapsed_ms bigint NOT NULL CHECK (elapsed_ms >= 0),
    anchor_tick bigint,
    anchor_utc_ms bigint,
    CHECK ((anchor_tick IS NULL) = (anchor_utc_ms IS NULL)),
    UNIQUE (object_id, vod_id, capture_generation)
);
CREATE INDEX media_utc_epochs_object ON media_utc_epochs (object_id, elapsed_ms, id);
CREATE TABLE media_utc_assets (
    epoch_id text NOT NULL REFERENCES media_utc_epochs(id) ON DELETE CASCADE,
    name text NOT NULL,
    file_offset bigint NOT NULL CHECK (file_offset >= 0),
    file_length bigint NOT NULL CHECK (file_length > 0),
    from_ms bigint NOT NULL CHECK (from_ms >= 0),
    to_ms bigint NOT NULL,
    start_tick bigint,
    end_tick bigint,
    independent boolean NOT NULL DEFAULT false,
    -- Only committed, validated source slices and exact content-addressable copies may be exposed.
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    CHECK ((name = 'init.mp4' AND from_ms = to_ms AND start_tick IS NULL AND end_tick IS NULL)
        OR (name <> 'init.mp4' AND to_ms > from_ms AND start_tick >= 0 AND end_tick > start_tick)),
    PRIMARY KEY (epoch_id, name)
);
CREATE INDEX media_utc_assets_axis ON media_utc_assets (epoch_id, from_ms, to_ms);
