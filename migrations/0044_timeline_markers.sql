-- phase: expand
-- Stored object timeline markers (creator highlights/chapters), merged into media.timeline@1 markers with the
-- derived restart markers. Writes bump the object's timeline revision so readers reconcile through the snapshot.
CREATE TABLE media_timeline_markers (
    object_id text COLLATE "C" NOT NULL REFERENCES media_objects(id) ON DELETE CASCADE,
    marker_id text COLLATE "C" NOT NULL CHECK (marker_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
    at_ms bigint NOT NULL CHECK (at_ms >= 0 AND at_ms <= 9007199254740991),
    kind text COLLATE "C" NOT NULL CHECK (kind IN ('highlight', 'chapter', 'restart')),
    updated_by text COLLATE "C",
    updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (object_id, marker_id)
);
CREATE INDEX media_timeline_markers_object_at ON media_timeline_markers (object_id, at_ms, marker_id);
