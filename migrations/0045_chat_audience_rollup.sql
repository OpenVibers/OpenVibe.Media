-- phase: expand
-- Chat audience rollup (12-20): server-level and legacy channel beacons are a separate owner-only rollup so a
-- room beacon and the server beacon on one page never count twice in site totals or fire duplicate milestone
-- notices. Existing chat:server/channel rows move out of the public counters and site totals; room rows stay
-- ordinary items. Chat ownership is not trusted from browsers: only Chat's service principal may bind a ref's
-- owner in content_view_chat_owners, and legacy browser-supplied chat creator values are cleared.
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

CREATE TABLE IF NOT EXISTS content_view_chat_owners (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C",
    updated_at text COLLATE "C" DEFAULT ov_now(),
    PRIMARY KEY (service, kind, item_id)
);

-- Cut over existing chat:server/channel totals and actor windows into the audience rollup, without trusting their
-- legacy browser-supplied creator. Their old day/site-day/hour/bot/retention/milestone rows leave the ordinary
-- tables so site totals and Report stop inflating from the old cutover.
INSERT INTO content_view_audience_counts
    (service, kind, item_id, site, creator_subject, views, impressions, previews, opens, plays, bot_views,
     watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at)
SELECT service, kind, item_id, site, NULL, views, impressions, previews, opens, plays, bot_views,
       watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at
FROM content_view_counts WHERE service = 'chat' AND kind IN ('server', 'channel');

INSERT INTO content_view_audience_actors
    (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
     last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms)
SELECT service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
       last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms
FROM content_view_actors WHERE service = 'chat' AND kind IN ('server', 'channel');

DELETE FROM content_view_counts WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_actors WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_days WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_site_days WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_hours WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_bot_days WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_retention WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_milestones WHERE service = 'chat' AND kind IN ('server', 'channel');
DELETE FROM content_view_addr_days WHERE item_key LIKE 'chat:server:%' OR item_key LIKE 'chat:channel:%';

UPDATE content_view_counts SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
UPDATE content_view_audience_counts SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
UPDATE content_view_days SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
UPDATE content_view_site_days SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
UPDATE content_view_hours SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
UPDATE content_view_bot_days SET creator_subject = NULL WHERE service = 'chat' AND creator_subject IS NOT NULL;
