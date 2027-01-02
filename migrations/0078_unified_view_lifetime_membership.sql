-- phase: expand
-- Three lifetime qualifications only. The source actor is already a keyed
-- hash; bind it to the item before keeping it. No reusable actor, raw session,
-- subject, address, site, or timestamp is retained in this table.
CREATE TABLE content_view_lifetime_membership (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    member_key text COLLATE "C" NOT NULL,
    people boolean NOT NULL,
    engaged boolean NOT NULL,
    completed boolean NOT NULL,
    PRIMARY KEY (service, kind, item_id, member_key)
);

CREATE FUNCTION ov_view_member_key(service text, kind text, item_id text, actor text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $$ SELECT encode(sha256(convert_to(jsonb_build_array($1, $2, $3, $4)::text, 'UTF8')), 'hex') $$;

-- Capture still-present history and any qualified old-version actor writes
-- during the transition. Previously pruned identities cannot be recovered.
LOCK TABLE content_view_actors IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO content_view_lifetime_membership (service, kind, item_id, member_key, people, engaged, completed)
SELECT service, kind, item_id, ov_view_member_key(service, kind, item_id, actor),
       people_ms IS NOT NULL, engaged_ms IS NOT NULL, completed_ms IS NOT NULL
FROM content_view_actors
WHERE people_ms IS NOT NULL OR engaged_ms IS NOT NULL OR completed_ms IS NOT NULL;

CREATE FUNCTION ov_remember_view_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (OLD.people_ms IS NOT NULL) = (NEW.people_ms IS NOT NULL)
            AND (OLD.engaged_ms IS NOT NULL) = (NEW.engaged_ms IS NOT NULL)
            AND (OLD.completed_ms IS NOT NULL) = (NEW.completed_ms IS NOT NULL) THEN
            RETURN NEW;
        END IF;
    END IF;
    IF NEW.people_ms IS NOT NULL OR NEW.engaged_ms IS NOT NULL OR NEW.completed_ms IS NOT NULL THEN
        INSERT INTO content_view_lifetime_membership (service, kind, item_id, member_key, people, engaged, completed)
        VALUES (NEW.service, NEW.kind, NEW.item_id, ov_view_member_key(NEW.service, NEW.kind, NEW.item_id, NEW.actor),
                NEW.people_ms IS NOT NULL, NEW.engaged_ms IS NOT NULL, NEW.completed_ms IS NOT NULL)
        ON CONFLICT (service, kind, item_id, member_key) DO UPDATE SET
            people = content_view_lifetime_membership.people OR excluded.people,
            engaged = content_view_lifetime_membership.engaged OR excluded.engaged,
            completed = content_view_lifetime_membership.completed OR excluded.completed;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER content_view_lifetime_remember
    AFTER INSERT OR UPDATE OF people_ms, engaged_ms, completed_ms ON content_view_actors
    FOR EACH ROW EXECUTE FUNCTION ov_remember_view_membership();

-- Follow the aggregate's lifetime (not the short-lived actor row's lifetime).
CREATE FUNCTION ov_forget_view_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM content_view_lifetime_membership
        WHERE service = OLD.service AND kind = OLD.kind AND item_id = OLD.item_id;
    RETURN OLD;
END $$;
CREATE TRIGGER content_view_lifetime_forget
    AFTER DELETE ON content_view_counts
    FOR EACH ROW EXECUTE FUNCTION ov_forget_view_membership();
