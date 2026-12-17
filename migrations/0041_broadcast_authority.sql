-- phase: expand
-- D17 canonical broadcast authority. Activate only after the D14 0039/0040
-- migrations: the SDK refuses a subsequently added migration below 0041.
-- No legacy object, VOD, playback row, or active stream is backfilled here.
CREATE TABLE media_broadcasts (
    object_id text COLLATE "C" PRIMARY KEY REFERENCES media_objects(id) ON DELETE CASCADE,
    owner_subject text COLLATE "C" NOT NULL,
    source_key text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    state text NOT NULL CHECK (state IN ('live','interrupted','ended')),
    generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
    interrupted_at timestamptz,
    rejoin_until_at timestamptz,
    interruption_reason text CHECK (interruption_reason IN ('restart','network','away','unknown')),
    ended_at timestamptz,
    end_reason text CHECK (end_reason IN ('creator_end','grace_expired')),
    changed_at timestamptz NOT NULL,
    CHECK ((interrupted_at IS NULL) = (rejoin_until_at IS NULL)),
    CHECK ((interrupted_at IS NULL) = (interruption_reason IS NULL)),
    CHECK (rejoin_until_at IS NULL OR rejoin_until_at = interrupted_at + interval '30 minutes'),
    CHECK (state <> 'interrupted' OR interrupted_at IS NOT NULL),
    CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
    CHECK ((state = 'ended') = (end_reason IS NOT NULL))
);

-- Alias a verified individual Live history row, not a slot, channel, or
-- ephemeral upstream publisher id. Aliases are never retargeted.
CREATE TABLE media_broadcast_live_aliases (
    live_stream_id bigint PRIMARY KEY CHECK (live_stream_id BETWEEN 1 AND 9007199254740991),
    object_id text COLLATE "C" NOT NULL REFERENCES media_broadcasts(object_id) ON DELETE CASCADE,
    UNIQUE (live_stream_id, object_id)
);
CREATE INDEX media_broadcast_live_aliases_object ON media_broadcast_live_aliases(object_id);

-- Only a separately trusted producer may provision a reservation after
-- verifying source/owner scope. There is no legacy backfill or allocator.
CREATE TABLE media_broadcast_source_reservations (
    reservation_digest text PRIMARY KEY CHECK (reservation_digest ~ '^[0-9a-f]{64}$'),
    object_id text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C" NOT NULL,
    live_stream_id bigint NOT NULL CHECK (live_stream_id BETWEEN 1 AND 9007199254740991),
    legacy_vod_id bigint NOT NULL CHECK (legacy_vod_id BETWEEN 1 AND 9007199254740991),
    source_key text COLLATE "C" NOT NULL,
    visibility text NOT NULL CHECK (visibility IN ('public','unlisted','private')),
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
    consumed_at timestamptz CHECK (isfinite(consumed_at) AND consumed_at < expires_at)
);

CREATE TABLE media_broadcast_parts (
    object_id text COLLATE "C" NOT NULL REFERENCES media_broadcasts(object_id) ON DELETE CASCADE,
    part_id text COLLATE "C" NOT NULL,
    live_stream_id bigint NOT NULL,
    -- A legacy id is a protected source, never another public broadcast id.
    legacy_vod_id bigint UNIQUE CHECK (legacy_vod_id BETWEEN 1 AND 9007199254740991),
    generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
    owner_fence_digest text NOT NULL CHECK (owner_fence_digest ~ '^[0-9a-f]{64}$'),
    reconciler_digest text CHECK (reconciler_digest ~ '^[0-9a-f]{64}$'),
    reconcile_until_at timestamptz,
    journal_lineage text COLLATE "C" NOT NULL,
    lease_until_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('writing','fenced','sealed','abandoned')),
    from_ms bigint NOT NULL CHECK (from_ms BETWEEN 0 AND 9007199254740991),
    to_ms bigint CHECK (to_ms BETWEEN 0 AND 9007199254740991),
    sealed_at timestamptz,
    gap_reason text NOT NULL CHECK (gap_reason IN ('restart','network','away','unknown')),
    first_tick bigint CHECK (first_tick BETWEEN 0 AND 9007199254740991),
    next_tick bigint CHECK (next_tick BETWEEN 0 AND 9007199254740991),
    timescale integer CHECK (timescale > 0),
    sequence integer NOT NULL DEFAULT 0 CHECK (sequence BETWEEN 0 AND 1000000),
    manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (object_id, part_id),
    UNIQUE (object_id, generation),
    FOREIGN KEY (live_stream_id, object_id) REFERENCES media_broadcast_live_aliases(live_stream_id, object_id),
    CHECK ((reconciler_digest IS NULL) = (reconcile_until_at IS NULL)),
    CHECK (reconciler_digest IS NULL OR state = 'fenced'),
    CHECK ((sequence = 0) = (first_tick IS NULL)),
    CHECK ((first_tick IS NULL) = (next_tick IS NULL)),
    CHECK ((first_tick IS NULL) = (timescale IS NULL)),
    CHECK (next_tick >= first_tick),
    CHECK ((state = 'sealed') = (to_ms IS NOT NULL)),
    CHECK ((state = 'sealed') = (sealed_at IS NOT NULL)),
    CHECK (state <> 'sealed' OR (sequence > 0 AND to_ms > from_ms))
);
CREATE UNIQUE INDEX media_broadcast_parts_writer ON media_broadcast_parts(object_id) WHERE state = 'writing';

CREATE TABLE media_broadcast_fragments (
    object_id text COLLATE "C" NOT NULL,
    part_id text COLLATE "C" NOT NULL,
    sequence integer NOT NULL CHECK (sequence BETWEEN 1 AND 1000000),
    from_tick bigint NOT NULL CHECK (from_tick BETWEEN 0 AND 9007199254740991),
    to_tick bigint NOT NULL CHECK (to_tick BETWEEN 1 AND 9007199254740991 AND to_tick > from_tick),
    length integer NOT NULL CHECK (length BETWEEN 1 AND 268435456),
    timescale integer NOT NULL CHECK (timescale > 0),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (object_id, part_id, sequence),
    FOREIGN KEY (object_id, part_id) REFERENCES media_broadcast_parts(object_id, part_id) ON DELETE CASCADE
);

-- An expired local reconciliation token may not become a new fence.
CREATE TABLE media_broadcast_reconcile_fences (
    object_id text COLLATE "C" NOT NULL,
    part_id text COLLATE "C" NOT NULL,
    fence_digest text NOT NULL CHECK (fence_digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (object_id, part_id, fence_digest),
    FOREIGN KEY (object_id, part_id) REFERENCES media_broadcast_parts(object_id, part_id) ON DELETE CASCADE
);

-- Durable receipts carry replay-safe shapes and an opaque internal lineage,
-- not raw idempotency keys, owner credentials, aliases or storage paths.
CREATE TABLE media_broadcast_operations (
    object_id text COLLATE "C" NOT NULL REFERENCES media_broadcasts(object_id) ON DELETE CASCADE,
    actor_digest text NOT NULL,
    action text NOT NULL,
    key_digest text NOT NULL,
    fingerprint text NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY (object_id, actor_digest, action, key_digest)
);
