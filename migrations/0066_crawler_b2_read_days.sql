-- phase: expand
-- Reservations for crawler reads redirected to B2. The UTC day and crawler name survive service restarts.
CREATE TABLE IF NOT EXISTS media_crawler_b2_read_days (
    day        text COLLATE "C" NOT NULL,
    crawler    text COLLATE "C" NOT NULL,
    bytes      bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, crawler)
);
