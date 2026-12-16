-- phase: expand
-- Watch-time curve (Task 10, 12-16; creator analytics research: the retention curve is the most useful creator
-- chart). content_view_retention counts real viewers in 20 buckets of the item's length, by the furthest 5 % they
-- reached (watch events with of_seconds only; never live). Each person is in exactly one bucket per item:
-- content_view_actors.furthest_bucket remembers where they are, and when they go further, recordOne moves them from
-- the old bucket to the new one in the same transaction. No identifier beyond the actor's keyed hash already in
-- content_view_actors is stored.
--
-- 0034 is views.milestone (OpenVibers/OpenVibe.Media#630, Task 9) when that merges first.
CREATE TABLE content_view_retention (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    bucket smallint NOT NULL CHECK (bucket >= 0 AND bucket <= 19),
    people bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (service, kind, item_id, bucket)
);

ALTER TABLE content_view_actors
    ADD COLUMN furthest_bucket smallint CHECK (furthest_bucket IS NULL OR (furthest_bucket >= 0 AND furthest_bucket <= 19));
