-- phase: expand
-- Bytes read out of B2 (the paid store), per UTC day and purpose (server/placement/b2-reads.js). Service-wide like
-- the store's daily download cap it is held against: no tenant, object, key, address or person, only sums.
CREATE TABLE IF NOT EXISTS media_b2_read_days (
    day        text COLLATE "C" NOT NULL,          -- YYYY-MM-DD, UTC
    purpose    text COLLATE "C" NOT NULL,
    reads      bigint NOT NULL DEFAULT 0,
    bytes      bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, purpose)
);
