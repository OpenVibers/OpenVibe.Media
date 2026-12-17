-- phase: expand
-- After #658 0039/0040 and broadcast authority 0041. Ordinary schema only:
-- the optional private source namespace is separately provisioned by its
-- database owner, not by the app's migration role or automatic bootstrap.
ALTER TABLE media_broadcast_parts
    ADD COLUMN dedicated_source_id text COLLATE "C" UNIQUE CHECK (dedicated_source_id ~ '^src_[0-9a-f]{32}$'),
    ADD CONSTRAINT media_broadcast_parts_source_kind
        CHECK (num_nonnulls(legacy_vod_id, dedicated_source_id) = 1);

CREATE INDEX media_broadcast_parts_dedicated_object
    ON media_broadcast_parts(object_id) WHERE dedicated_source_id IS NOT NULL;
CREATE INDEX media_broadcasts_owner_subject ON media_broadcasts(owner_subject);

-- Account erasure revocation is monotone; no ordinary native restore or
-- projection changes it. This is not logical End or a byte erasure receipt.
ALTER TABLE media_broadcasts ADD COLUMN dedicated_revoked_at timestamptz;
