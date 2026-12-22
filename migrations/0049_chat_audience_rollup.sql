-- phase: expand
-- Chat audience rollup (12-20): server-level and legacy channel beacons are a separate owner-only rollup so a
-- room beacon and the server beacon on one page never count twice in site totals or fire duplicate milestone
-- notices. The expand migration is non-destructive: legacy rows stay in the old tables so older Media instances
-- and rollback keep working; new writes dual-write the old tables (with the trigger skip flag) and the audience
-- rollup, while triggers mirror ordinary old-version writes into the audience same counts/actor state. New readers
-- exclude chat:server/channel rows from the old rollups, so neither legacy data nor old-version writes inflate site
-- totals or Report. Chat ownership is never trusted from browsers: only Chat's service principal may bind/clear a
-- ref's owner in content_view_chat_owners; reads derive Chat creator attribution through that table.

-- Take every lock this migration needs first, in an old instance's write order (actors, then counts, days, site
-- days, hours), so a write already in flight on an old instance waits or finishes instead of deadlocking against
-- the trigger DDL below. SHARE ROW EXCLUSIVE is what CREATE TRIGGER needs, so no lock is upgraded later.
LOCK TABLE content_view_actors IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE content_view_counts IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE content_view_days IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE content_view_site_days IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE content_view_hours IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE content_view_bot_days IN SHARE ROW EXCLUSIVE MODE;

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
    -- The per-item+actor advisory key was taken by trg_content_view_audience_actor_window before this row's lock
    -- (the new writer's order too); a delete (pruning) takes no advisory key after its row lock.
    IF TG_OP = 'DELETE' THEN
        DELETE FROM content_view_audience_actors
         WHERE service = OLD.service AND kind = OLD.kind AND item_id = OLD.item_id AND actor = OLD.actor;
        RETURN OLD;
    END IF;
    INSERT INTO content_view_audience_actors
        (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, completed_ms,
         last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms)
    VALUES (NEW.service, NEW.kind, NEW.item_id, NEW.actor, NEW.first_ms, NEW.last_view_ms, NEW.last_public_ms,
            NEW.people_ms, NEW.completed_ms, NEW.last_seen_ms, NEW.watched_seconds, NEW.engaged_ms, NEW.live,
            NEW.furthest_bucket, NEW.chat_ms)
    -- An exact copy of the old row as stored: trg_content_view_audience_actor_keep has already kept the accepted
    -- timestamps over an older or suppressed old-instance measurement, so the audience window never diverges from it.
    ON CONFLICT (service, kind, item_id, actor) DO UPDATE SET
        first_ms = LEAST(content_view_audience_actors.first_ms, EXCLUDED.first_ms),
        last_view_ms = EXCLUDED.last_view_ms,
        last_public_ms = EXCLUDED.last_public_ms,
        people_ms = EXCLUDED.people_ms,
        completed_ms = EXCLUDED.completed_ms,
        last_seen_ms = EXCLUDED.last_seen_ms,
        watched_seconds = EXCLUDED.watched_seconds,
        engaged_ms = EXCLUDED.engaged_ms,
        live = EXCLUDED.live,
        furthest_bucket = EXCLUDED.furthest_bucket,
        chat_ms = EXCLUDED.chat_ms;
    RETURN NEW;
END $$;

CREATE TRIGGER trg_content_view_audience_actors
    AFTER INSERT OR UPDATE OR DELETE ON content_view_actors
    FOR EACH ROW EXECUTE FUNCTION sync_audience_actors();

-- An old instance decides an audience view from an actor window it read without any lock, then upserts the actor.
-- Before that upsert takes its row lock, this trigger takes the shared per-item+actor key (the same key, in the same
-- order, as the new writer), reads the window as committed now and notes which of the old writer's counts that window
-- no longer allows. The counter triggers below then drop exactly those from the same transaction's rollup deltas, so
-- an open counted by a new (or another old) writer in between is counted once in every rollup, in either order.
CREATE OR REPLACE FUNCTION check_audience_actor_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f record;
BEGIN
    IF current_setting('ov.views_audience_skip', true) = '1' THEN
        RETURN NEW;
    END IF;
    IF NOT (NEW.service = 'chat' AND NEW.kind IN ('server', 'channel')) THEN
        RETURN NEW;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('media.views:' || NEW.service || ':' || NEW.kind || ':' || NEW.item_id || ':' || NEW.actor));
    SELECT last_view_ms, last_public_ms, people_ms, completed_ms, watched_seconds, engaged_ms, chat_ms INTO f
      FROM content_view_actors
     WHERE service = NEW.service AND kind = NEW.kind AND item_id = NEW.item_id AND actor = NEW.actor;
    IF NOT FOUND THEN
        PERFORM set_config('ov.views_audience_window', '', true);
        RETURN NEW;
    END IF;
    -- NEW.last_seen_ms is the old writer's clock; 1800000 ms is its real-view window (WINDOW_MS).
    PERFORM set_config('ov.views_audience_window', json_build_object(
        'service', NEW.service, 'kind', NEW.kind, 'item_id', NEW.item_id, 'actor', NEW.actor,
        'now', NEW.last_seen_ms, 'public_ms', f.last_public_ms, 'live', COALESCE(NEW.live, false),
        'no_real', f.last_view_ms IS NOT NULL AND NEW.last_seen_ms - f.last_view_ms < 1800000,
        'no_person', f.people_ms IS NOT NULL OR (f.last_view_ms IS NOT NULL AND NEW.last_seen_ms - f.last_view_ms < 1800000),
        'no_engaged', f.engaged_ms IS NOT NULL,
        'no_completed', f.completed_ms IS NOT NULL,
        'no_chat', f.chat_ms IS NOT NULL AND floor(f.chat_ms / 86400000.0) = floor(NEW.last_seen_ms / 86400000.0),
        'max_seconds', GREATEST(0, COALESCE(NEW.watched_seconds, 0) - COALESCE(f.watched_seconds, 0)))::text, true);
    RETURN NEW;
END $$;

CREATE TRIGGER trg_content_view_audience_actor_window
    BEFORE INSERT ON content_view_actors
    FOR EACH ROW EXECUTE FUNCTION check_audience_actor_window();

-- The old writer's upsert then merges its measurement into the committed row (its ON CONFLICT ... DO UPDATE fires this
-- BEFORE UPDATE trigger). A measurement the window above did not allow, or one older than the accepted row, must not
-- move the window: the accepted timestamps stay authoritative, so the next interval is measured from them and counted
-- once (an explicit start after its public gap, a continuation only after WINDOW_MS). The real-view, person, last-seen
-- and chat timestamps are kept here; the public timestamp depends on the kind of view, which only the counter delta
-- names, so dedup_audience_counters keeps it when it drops the public count.
CREATE OR REPLACE FUNCTION keep_audience_actor_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w jsonb; raw text;
BEGIN
    IF current_setting('ov.views_audience_skip', true) = '1' THEN
        RETURN NEW;
    END IF;
    IF NOT (NEW.service = 'chat' AND NEW.kind IN ('server', 'channel')) THEN
        RETURN NEW;
    END IF;
    -- Never move a timestamp back, whatever the old writer measured or read.
    IF NEW.last_view_ms < OLD.last_view_ms THEN NEW.last_view_ms := OLD.last_view_ms; END IF;
    IF NEW.last_public_ms < OLD.last_public_ms THEN NEW.last_public_ms := OLD.last_public_ms; END IF;
    NEW.last_seen_ms := GREATEST(OLD.last_seen_ms, NEW.last_seen_ms);
    NEW.chat_ms := GREATEST(OLD.chat_ms, NEW.chat_ms);
    raw := current_setting('ov.views_audience_window', true);
    IF raw IS NULL OR raw = '' THEN
        RETURN NEW;
    END IF;
    w := raw::jsonb;
    IF w->>'service' IS DISTINCT FROM NEW.service OR w->>'kind' IS DISTINCT FROM NEW.kind
       OR w->>'item_id' IS DISTINCT FROM NEW.item_id OR w->>'actor' IS DISTINCT FROM NEW.actor THEN
        RETURN NEW;
    END IF;
    -- A real view the window did not allow is not counted, so it does not restart the window either.
    IF (w->>'no_real')::boolean THEN NEW.last_view_ms := OLD.last_view_ms; END IF;
    IF (w->>'no_person')::boolean THEN NEW.people_ms := OLD.people_ms; END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER trg_content_view_audience_actor_keep
    BEFORE UPDATE ON content_view_actors
    FOR EACH ROW EXECUTE FUNCTION keep_audience_actor_window();

-- The old writer's counter deltas (INSERT ... ON CONFLICT values) for the ref whose window was checked above.
CREATE OR REPLACE FUNCTION dedup_audience_counters() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w jsonb; raw text; gap bigint;
BEGIN
    IF current_setting('ov.views_audience_skip', true) = '1' THEN
        RETURN NEW;
    END IF;
    IF NOT (NEW.service = 'chat' AND NEW.kind IN ('server', 'channel')) THEN
        RETURN NEW;
    END IF;
    raw := current_setting('ov.views_audience_window', true);
    IF raw IS NULL OR raw = '' THEN
        RETURN NEW;
    END IF;
    w := raw::jsonb;
    IF w->>'service' IS DISTINCT FROM NEW.service OR w->>'kind' IS DISTINCT FROM NEW.kind OR w->>'item_id' IS DISTINCT FROM NEW.item_id THEN
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'content_view_hours' THEN
        IF (w->>'no_real')::boolean THEN NEW.views := 0; END IF;
        IF (w->>'no_engaged')::boolean THEN NEW.engaged := 0; END IF;
        RETURN NEW;
    END IF;
    -- The public gap of the old writer's kind of view (PUBLIC_GAP_MS), read from which counter it added. A play is
    -- held to the explicit-start gap, the shortest one the old writer could have counted it under (its delta does
    -- not say whether the event was a start); a continuation's WINDOW_MS then applies to the next event, which
    -- every writer measures from the accepted last_public_ms kept below and in keep_audience_actor_window.
    IF NEW.views > 0 AND w->>'public_ms' IS NOT NULL THEN
        gap := CASE WHEN NEW.impressions > 0 THEN 300000
                    WHEN NEW.plays > 0 AND NOT (w->>'live')::boolean THEN 10000
                    ELSE 60000 END;
        IF (w->>'now')::bigint - (w->>'public_ms')::bigint < gap THEN
            NEW.views := 0; NEW.impressions := 0; NEW.previews := 0; NEW.opens := 0; NEW.plays := 0;
            -- The dropped public view does not restart the public gap: the accepted timestamp stays in both actor
            -- tables (this transaction already holds both rows; the skip flag keeps the mirror and keep triggers out).
            IF TG_TABLE_NAME = 'content_view_counts' THEN
                PERFORM set_config('ov.views_audience_skip', '1', true);
                UPDATE content_view_actors SET last_public_ms = (w->>'public_ms')::bigint
                 WHERE service = NEW.service AND kind = NEW.kind AND item_id = NEW.item_id AND actor = w->>'actor';
                UPDATE content_view_audience_actors SET last_public_ms = (w->>'public_ms')::bigint
                 WHERE service = NEW.service AND kind = NEW.kind AND item_id = NEW.item_id AND actor = w->>'actor';
                PERFORM set_config('ov.views_audience_skip', '', true);
            END IF;
        END IF;
    END IF;
    IF (w->>'no_real')::boolean THEN NEW.watched := 0; END IF;
    IF (w->>'no_person')::boolean THEN NEW.people := 0; END IF;
    IF (w->>'no_engaged')::boolean THEN NEW.engaged := 0; END IF;
    IF (w->>'no_completed')::boolean THEN NEW.completed := 0; END IF;
    IF (w->>'no_chat')::boolean THEN NEW.chats := 0; END IF;
    NEW.watch_seconds := LEAST(NEW.watch_seconds, (w->>'max_seconds')::double precision);
    RETURN NEW;
END $$;

CREATE TRIGGER trg_content_view_counts_audience_dedup
    BEFORE INSERT ON content_view_counts
    FOR EACH ROW EXECUTE FUNCTION dedup_audience_counters();
CREATE TRIGGER trg_content_view_days_audience_dedup
    BEFORE INSERT ON content_view_days
    FOR EACH ROW EXECUTE FUNCTION dedup_audience_counters();
CREATE TRIGGER trg_content_view_site_days_audience_dedup
    BEFORE INSERT ON content_view_site_days
    FOR EACH ROW EXECUTE FUNCTION dedup_audience_counters();
CREATE TRIGGER trg_content_view_hours_audience_dedup
    BEFORE INSERT ON content_view_hours
    FOR EACH ROW EXECUTE FUNCTION dedup_audience_counters();

-- Chat creator attribution a write stores is never its event data: a binding (or its clearing) wins; unbound, before
-- Chat activates the trusted reader, the item's own stored attribution; after activation none. The new writer
-- resolves this itself under the ownership lock (and marks its transaction); this covers an old instance, during
-- the rollout or after a rollback, so a cleared or transferred owner never comes back through a browser's creator.
CREATE OR REPLACE FUNCTION guard_chat_view_creator() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b record; active boolean;
BEGIN
    IF NOT (NEW.service = 'chat' AND NEW.kind IN ('server', 'channel', 'room')) THEN
        RETURN NEW;
    END IF;
    IF current_setting('ov.views_chat_owner', true) = '1' THEN
        RETURN NEW;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtext('media.views.chat-owner'));
    SELECT owner_subject INTO b FROM content_view_chat_owners
     WHERE service = 'chat' AND kind = NEW.kind AND item_id = NEW.item_id;
    IF FOUND THEN
        NEW.creator_subject := b.owner_subject;
        RETURN NEW;
    END IF;
    SELECT reads_active INTO active FROM content_view_chat_owner_stage WHERE id = 1;
    IF COALESCE(active, false) THEN
        NEW.creator_subject := NULL;
    ELSE
        NEW.creator_subject := (SELECT creator_subject FROM content_view_counts
                                 WHERE service = 'chat' AND kind = NEW.kind AND item_id = NEW.item_id);
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER trg_content_view_counts_chat_creator
    BEFORE INSERT ON content_view_counts
    FOR EACH ROW EXECUTE FUNCTION guard_chat_view_creator();
CREATE TRIGGER trg_content_view_days_chat_creator
    BEFORE INSERT ON content_view_days
    FOR EACH ROW EXECUTE FUNCTION guard_chat_view_creator();
CREATE TRIGGER trg_content_view_site_days_chat_creator
    BEFORE INSERT ON content_view_site_days
    FOR EACH ROW EXECUTE FUNCTION guard_chat_view_creator();
CREATE TRIGGER trg_content_view_hours_chat_creator
    BEFORE INSERT ON content_view_hours
    FOR EACH ROW EXECUTE FUNCTION guard_chat_view_creator();
CREATE TRIGGER trg_content_view_bot_days_chat_creator
    BEFORE INSERT ON content_view_bot_days
    FOR EACH ROW EXECUTE FUNCTION guard_chat_view_creator();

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


