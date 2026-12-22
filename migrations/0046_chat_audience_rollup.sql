-- phase: expand
-- Chat audience rollup (12-20): server-level and legacy channel beacons are a separate owner-only rollup so a
-- room beacon and the server beacon on one page never count twice in site totals or fire duplicate milestone
-- notices. The expand migration is non-destructive: legacy rows stay in the old tables so older Media instances
-- and rollback keep working; new writes dual-write the old tables (with the trigger skip flag) and the audience
-- rollup, while triggers mirror ordinary old-version writes into the audience same counts/actor state. New readers
-- exclude chat:server/channel rows from the old rollups, so neither legacy data nor old-version writes inflate site
-- totals or Report. Chat ownership is never trusted from browsers: only Chat's service principal may bind/clear a
-- ref's owner in content_view_chat_owners; reads derive Chat creator attribution through that table.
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

-- Staged reader switch (12-21 review): legacy creator attribution stays in charge until Chat #942 has completed
-- a full trusted-ownership backfill and explicitly activates this switch. Until then historical owners keep
-- their reads (and rollback keeps working because every binding write mirrors the legacy creator columns);
-- after activation only content_view_chat_owners grants Chat ownership.
CREATE TABLE IF NOT EXISTS content_view_chat_owner_stage (
    id integer PRIMARY KEY CHECK (id = 1),
    reads_active boolean NOT NULL DEFAULT false,
    activated_at text COLLATE "C",
    updated_at text COLLATE "C" DEFAULT ov_now()
);
INSERT INTO content_view_chat_owner_stage (id, reads_active) VALUES (1, false)
ON CONFLICT (id) DO NOTHING;

-- Create the old-write mirror triggers before reading legacy rows: their DDL lock prevents a concurrent
-- old-version write from committing between the backfill snapshot and trigger activation.
-- Mirror ordinary old-version writes on content_view_counts into the audience rollup. New-version writes set
-- ov.views_audience_skip locally and update the rollup directly (they dual-write this old table too).
CREATE OR REPLACE FUNCTION sync_audience_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('ov.views_audience_skip', true) = '1' THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    IF NOT (COALESCE(NEW.service, OLD.service) = 'chat' AND COALESCE(NEW.kind, OLD.kind) IN ('server', 'channel')) THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    IF TG_OP = 'INSERT' THEN
        INSERT INTO content_view_audience_counts
            (service, kind, item_id, site, creator_subject, views, impressions, previews, opens, plays, bot_views,
             watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at)
        VALUES (NEW.service, NEW.kind, NEW.item_id, NEW.site, NEW.creator_subject, NEW.views, NEW.impressions, NEW.previews,
                NEW.opens, NEW.plays, NEW.bot_views, NEW.watched, NEW.people, NEW.engaged, NEW.completed,
                NEW.watch_seconds, NEW.chats, NEW.live_peak, COALESCE(NEW.updated_at, ov_now()))
        ON CONFLICT (service, kind, item_id) DO UPDATE SET
            views = content_view_audience_counts.views + EXCLUDED.views,
            impressions = content_view_audience_counts.impressions + EXCLUDED.impressions,
            previews = content_view_audience_counts.previews + EXCLUDED.previews,
            opens = content_view_audience_counts.opens + EXCLUDED.opens,
            plays = content_view_audience_counts.plays + EXCLUDED.plays,
            bot_views = content_view_audience_counts.bot_views + EXCLUDED.bot_views,
            watched = content_view_audience_counts.watched + EXCLUDED.watched,
            people = content_view_audience_counts.people + EXCLUDED.people,
            engaged = content_view_audience_counts.engaged + EXCLUDED.engaged,
            completed = content_view_audience_counts.completed + EXCLUDED.completed,
            watch_seconds = content_view_audience_counts.watch_seconds + EXCLUDED.watch_seconds,
            chats = content_view_audience_counts.chats + EXCLUDED.chats,
            site = COALESCE(content_view_audience_counts.site, EXCLUDED.site),
            creator_subject = COALESCE(content_view_audience_counts.creator_subject, EXCLUDED.creator_subject),
            live_peak = CASE WHEN EXCLUDED.live_peak IS NULL THEN content_view_audience_counts.live_peak
                             ELSE GREATEST(COALESCE(content_view_audience_counts.live_peak, 0), EXCLUDED.live_peak) END,
            updated_at = EXCLUDED.updated_at;
    ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO content_view_audience_counts
            (service, kind, item_id, site, creator_subject, views, impressions, previews, opens, plays, bot_views,
             watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at)
        VALUES (NEW.service, NEW.kind, NEW.item_id, NEW.site, NEW.creator_subject, NEW.views, NEW.impressions, NEW.previews,
                NEW.opens, NEW.plays, NEW.bot_views, NEW.watched, NEW.people, NEW.engaged, NEW.completed,
                NEW.watch_seconds, NEW.chats, NEW.live_peak, COALESCE(NEW.updated_at, ov_now()))
        ON CONFLICT (service, kind, item_id) DO UPDATE SET
            views = content_view_audience_counts.views + (NEW.views - OLD.views),
            impressions = content_view_audience_counts.impressions + (NEW.impressions - OLD.impressions),
            previews = content_view_audience_counts.previews + (NEW.previews - OLD.previews),
            opens = content_view_audience_counts.opens + (NEW.opens - OLD.opens),
            plays = content_view_audience_counts.plays + (NEW.plays - OLD.plays),
            bot_views = content_view_audience_counts.bot_views + (NEW.bot_views - OLD.bot_views),
            watched = content_view_audience_counts.watched + (NEW.watched - OLD.watched),
            people = content_view_audience_counts.people + (NEW.people - OLD.people),
            engaged = content_view_audience_counts.engaged + (NEW.engaged - OLD.engaged),
            completed = content_view_audience_counts.completed + (NEW.completed - OLD.completed),
            watch_seconds = content_view_audience_counts.watch_seconds + (NEW.watch_seconds - OLD.watch_seconds),
            chats = content_view_audience_counts.chats + (NEW.chats - OLD.chats),
            creator_subject = COALESCE(content_view_audience_counts.creator_subject, NEW.creator_subject),
            live_peak = CASE WHEN content_view_audience_counts.live_peak IS NULL THEN NEW.live_peak
                             WHEN NEW.live_peak IS NULL THEN content_view_audience_counts.live_peak
                             ELSE GREATEST(content_view_audience_counts.live_peak, NEW.live_peak) END,
            updated_at = COALESCE(NEW.updated_at, content_view_audience_counts.updated_at);
    ELSIF TG_OP = 'DELETE' THEN
        UPDATE content_view_audience_counts SET
            views = GREATEST(views - OLD.views, 0),
            impressions = GREATEST(impressions - OLD.impressions, 0),
            previews = GREATEST(previews - OLD.previews, 0),
            opens = GREATEST(opens - OLD.opens, 0),
            plays = GREATEST(plays - OLD.plays, 0),
            bot_views = GREATEST(bot_views - OLD.bot_views, 0),
            watched = GREATEST(watched - OLD.watched, 0),
            people = GREATEST(people - OLD.people, 0),
            engaged = GREATEST(engaged - OLD.engaged, 0),
            completed = GREATEST(completed - OLD.completed, 0),
            watch_seconds = GREATEST(watch_seconds - OLD.watch_seconds, 0),
            chats = GREATEST(chats - OLD.chats, 0),
            updated_at = ov_now()
        WHERE service = OLD.service AND kind = OLD.kind AND item_id = OLD.item_id;
    END IF;
    RETURN COALESCE(NEW, OLD);
END $$;

DROP TRIGGER IF EXISTS trg_content_view_audience_counts ON content_view_counts;
CREATE TRIGGER trg_content_view_audience_counts
    AFTER INSERT OR UPDATE OR DELETE ON content_view_counts
    FOR EACH ROW EXECUTE FUNCTION sync_audience_counts();

-- Mirror ordinary old-version actor window writes into the audience actor table.
CREATE OR REPLACE FUNCTION sync_audience_actors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('ov.views_audience_skip', true) = '1' THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    IF NOT (COALESCE(NEW.service, OLD.service) = 'chat' AND COALESCE(NEW.kind, OLD.kind) IN ('server', 'channel')) THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    -- Share the new writer's per-item+actor pre-count lock, taken in the same order as the new writer (old actor
    -- row first, then this lock, then the audience actor row) so mixed old/new writers never deadlock or race the
    -- same actor's pre-count window.
    IF TG_OP = 'DELETE' THEN
        PERFORM pg_advisory_xact_lock(hashtext('media.views:' || OLD.service || ':' || OLD.kind || ':' || OLD.item_id || ':' || OLD.actor));
        DELETE FROM content_view_audience_actors
         WHERE service = OLD.service AND kind = OLD.kind AND item_id = OLD.item_id AND actor = OLD.actor;
        RETURN OLD;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('media.views:' || NEW.service || ':' || NEW.kind || ':' || NEW.item_id || ':' || NEW.actor));
    INSERT INTO content_view_audience_actors
        (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
         last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms)
    VALUES (NEW.service, NEW.kind, NEW.item_id, NEW.actor, NEW.first_ms, NEW.last_view_ms, NEW.last_public_ms,
            NEW.people_ms, NEW.completed_ms, NEW.last_seen_ms, NEW.watched_seconds, NEW.engaged_ms, NEW.live,
            NEW.furthest_bucket, NEW.chat_ms)
    ON CONFLICT (service, kind, item_id, actor) DO UPDATE SET
        first_ms = LEAST(content_view_audience_actors.first_ms, EXCLUDED.first_ms),
        last_view_ms = COALESCE(EXCLUDED.last_view_ms, content_view_audience_actors.last_view_ms),
        last_public_ms = COALESCE(EXCLUDED.last_public_ms, content_view_audience_actors.last_public_ms),
        people_ms = COALESCE(content_view_audience_actors.people_ms, EXCLUDED.people_ms),
        completed_ms = COALESCE(content_view_audience_actors.completed_ms, EXCLUDED.completed_ms),
        last_seen_ms = EXCLUDED.last_seen_ms,
        watched_seconds = GREATEST(content_view_audience_actors.watched_seconds, EXCLUDED.watched_seconds),
        engaged_ms = COALESCE(content_view_audience_actors.engaged_ms, EXCLUDED.engaged_ms),
        live = content_view_audience_actors.live OR EXCLUDED.live,
        furthest_bucket = CASE WHEN EXCLUDED.furthest_bucket IS NULL THEN content_view_audience_actors.furthest_bucket
                               WHEN content_view_audience_actors.furthest_bucket IS NULL OR EXCLUDED.furthest_bucket > content_view_audience_actors.furthest_bucket
                               THEN EXCLUDED.furthest_bucket ELSE content_view_audience_actors.furthest_bucket END,
        chat_ms = COALESCE(EXCLUDED.chat_ms, content_view_audience_actors.chat_ms);
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_content_view_audience_actors ON content_view_actors;
CREATE TRIGGER trg_content_view_audience_actors
    AFTER INSERT OR UPDATE OR DELETE ON content_view_actors
    FOR EACH ROW EXECUTE FUNCTION sync_audience_actors();

-- Backfill the audience rollup from existing legacy rows, without removing or changing the legacy rows.
INSERT INTO content_view_audience_counts
    (service, kind, item_id, site, creator_subject, views, impressions, previews, opens, plays, bot_views,
     watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at)
SELECT service, kind, item_id, site, creator_subject, views, impressions, previews, opens, plays, bot_views,
       watched, people, engaged, completed, watch_seconds, chats, live_peak, updated_at
FROM content_view_counts WHERE service = 'chat' AND kind IN ('server', 'channel')
ON CONFLICT (service, kind, item_id) DO NOTHING;

INSERT INTO content_view_audience_actors
    (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
     last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms)
SELECT service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
       last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms
FROM content_view_actors WHERE service = 'chat' AND kind IN ('server', 'channel')
ON CONFLICT (service, kind, item_id, actor) DO NOTHING;


