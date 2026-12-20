-- phase: expand
-- Chat server audience rollup: server-level opens/watch/chats are a separate owner-only rollup so the room
-- beacon and the server beacon on one page never count twice in site totals or fire duplicate milestone notices.
CREATE TABLE IF NOT EXISTS content_view_audience_counts (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    site text COLLATE "C",
    creator_subject text COLLATE "C",
    views bigint NOT NULL DEFAULT 0,
    impressions bigint NOT NULL DEFAULT 0,
    previews bigint NOT NULL DEFAULT 0,
    opens bigint NOT NULL DEFAULT 0,
    plays bigint NOT NULL DEFAULT 0,
    bot_views bigint NOT NULL DEFAULT 0,
    watched bigint NOT NULL DEFAULT 0,
    people bigint NOT NULL DEFAULT 0,
    engaged bigint NOT NULL DEFAULT 0,
    completed bigint NOT NULL DEFAULT 0,
    watch_seconds double precision NOT NULL DEFAULT 0,
    chats bigint NOT NULL DEFAULT 0,
    live_peak bigint,
    updated_at text COLLATE "C" DEFAULT ov_now(),
    PRIMARY KEY (service, kind, item_id)
);

CREATE TABLE IF NOT EXISTS content_view_audience_actors (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    actor text COLLATE "C" NOT NULL,
    first_ms bigint NOT NULL,
    last_view_ms bigint,
    last_public_ms bigint,
    people_ms bigint,
    completed_ms bigint,
    last_seen_ms bigint,
    watched_seconds double precision NOT NULL DEFAULT 0,
    engaged_ms bigint,
    live boolean NOT NULL DEFAULT false,
    furthest_bucket integer,
    chat_ms bigint,
    PRIMARY KEY (service, kind, item_id, actor)
);
