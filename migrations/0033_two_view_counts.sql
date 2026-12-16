-- phase: expand
-- Two view counts (the owner, 12-16: "two viewer counts kinda like YouTube … one is overall views which counts people
-- scrolling past the feed … hovering … or bots … then … real raw unique viewer type shit … Only show real view counts to
-- the creators and admins").
--
--   views          the public number: every time the item was seen. A card half on screen for a second (impression), a
--                  hover preview, a page or room opened, a play or a replay, or a bot fetching it. Each person adds at
--                  most one per short gap, and bots one per hour each.
--   watched        real views: a person or anonymous session that actually watched (3 s of play, 5 s live, 5 s on a page
--                  or room, 10 s of a preview), once per 30 minutes. An address adds at most 3 anonymous people a day
--                  to an item (a household or a dorm behind one address).
--   people         distinct people and sessions who watched, ever.
--   engaged / completed / watch_seconds   30 s or a third (60 s live or in a room); 90 % of the length; time spent.
--
-- content_view_site_days splits every number by the site that delivered it (one picture on Live, Video and Media is
-- one item with three site rows). content_view_addr_days holds a keyed hash of the address under a salt that changes
-- every UTC day and is never stored: it counts people per address and item for the cap, and is deleted after 2 days.
-- No address, user agent or raw session id is stored anywhere.

ALTER TABLE content_view_counts
    ADD COLUMN impressions bigint NOT NULL DEFAULT 0,
    ADD COLUMN opens bigint NOT NULL DEFAULT 0,
    ADD COLUMN plays bigint NOT NULL DEFAULT 0,
    ADD COLUMN bot_views bigint NOT NULL DEFAULT 0,
    ADD COLUMN watched bigint NOT NULL DEFAULT 0,
    ADD COLUMN people bigint NOT NULL DEFAULT 0,
    ADD COLUMN completed bigint NOT NULL DEFAULT 0,
    ADD COLUMN watch_seconds double precision NOT NULL DEFAULT 0;

ALTER TABLE content_view_days
    ADD COLUMN impressions bigint NOT NULL DEFAULT 0,
    ADD COLUMN opens bigint NOT NULL DEFAULT 0,
    ADD COLUMN plays bigint NOT NULL DEFAULT 0,
    ADD COLUMN bot_views bigint NOT NULL DEFAULT 0,
    ADD COLUMN watched bigint NOT NULL DEFAULT 0,
    ADD COLUMN people bigint NOT NULL DEFAULT 0,
    ADD COLUMN completed bigint NOT NULL DEFAULT 0,
    ADD COLUMN watch_seconds double precision NOT NULL DEFAULT 0;

ALTER TABLE content_view_actors
    ADD COLUMN last_public_ms bigint,
    ADD COLUMN people_ms bigint,
    ADD COLUMN completed_ms bigint;

CREATE TABLE content_view_site_days (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    site text COLLATE "C" NOT NULL,
    day text COLLATE "C" NOT NULL,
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
    PRIMARY KEY (service, kind, item_id, site, day)
);
CREATE INDEX idx_content_view_site_days_day ON content_view_site_days(day, site);
CREATE INDEX idx_content_view_site_days_creator ON content_view_site_days(creator_subject, day);

CREATE TABLE content_view_addr_days (
    item_key text COLLATE "C" NOT NULL,
    addr text COLLATE "C" NOT NULL,
    day text COLLATE "C" NOT NULL,
    people integer NOT NULL DEFAULT 0,
    PRIMARY KEY (item_key, addr, day)
);
CREATE INDEX idx_content_view_addr_days_day ON content_view_addr_days(day);

-- What was counted before stays: a view under the old rules was a person or session that played at least a second, bots
-- refused, so the non-preview part is the starting real number; every actor already counted is one of its people.
UPDATE content_view_counts SET watched = GREATEST(views - previews, 0);
UPDATE content_view_days SET watched = GREATEST(views - previews, 0);
UPDATE content_view_actors SET people_ms = last_view_ms, last_public_ms = last_view_ms WHERE last_view_ms IS NOT NULL;
UPDATE content_view_counts c SET people = p.n
FROM (SELECT service, kind, item_id, COUNT(*) AS n FROM content_view_actors WHERE people_ms IS NOT NULL GROUP BY service, kind, item_id) p
WHERE c.service = p.service AND c.kind = p.kind AND c.item_id = p.item_id;
