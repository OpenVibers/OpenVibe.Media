-- phase: expand
-- D21 durable verified part-boundary and gap events. Additive only.
-- Existing broadcasts remain uncovered; this migration installs no routes or writer.
ALTER TABLE media_broadcasts ADD COLUMN timeline_events_covered boolean NOT NULL DEFAULT false;
ALTER TABLE media_broadcast_parts
    ADD COLUMN sealed_revision bigint,
    ADD COLUMN boundary_event_id text COLLATE "C",
    ADD COLUMN gap_event_id text COLLATE "C",
    ADD CONSTRAINT media_broadcast_part_sealed_revision
        CHECK (sealed_revision IS NULL OR (state='sealed' AND sealed_revision BETWEEN 1 AND 9007199254740991)),
    ADD CONSTRAINT media_broadcast_part_boundary_event
        CHECK ((sealed_revision IS NULL) = (boundary_event_id IS NULL)
            AND (boundary_event_id IS NULL OR boundary_event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$')),
    ADD CONSTRAINT media_broadcast_part_gap_event
        CHECK (gap_event_id IS NULL OR (boundary_event_id IS NOT NULL AND gap_event_id <> boundary_event_id
            AND gap_event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$')),
    ADD CONSTRAINT media_broadcast_part_boundary_unique UNIQUE (object_id,boundary_event_id),
    ADD CONSTRAINT media_broadcast_part_gap_unique UNIQUE (object_id,gap_event_id);
