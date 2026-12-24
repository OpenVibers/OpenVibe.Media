-- phase: expand
-- Sounds (plan-audio §3.5, docs/sounds.md): a sound is a versioned recipe over moments of Media objects; a render is the
-- audio file of one recipe version in one format, cached per owner by its render key. Renders are `asset` objects
-- derived from every source (media_variants), so migration 0013's trigger deletes them with any source. The trigger
-- below does the same for the sound itself, brings it back once every source is ready again, and lowers a sound's
-- visibility when a source's is lowered (never raises it).
CREATE TABLE IF NOT EXISTS media_sounds (
    id text COLLATE "C" PRIMARY KEY,
    app_id text COLLATE "C" NOT NULL,
    namespace text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C" NOT NULL,
    owner_user_id text COLLATE "C",
    title text NOT NULL DEFAULT '',
    head_version int NOT NULL DEFAULT 1,
    visibility text NOT NULL DEFAULT 'private',
    status text NOT NULL DEFAULT 'active',
    withdrawn_by text,
    withdrawn_reason text,
    deleted_by text,
    parent_sound_id text COLLATE "C",
    allow_remix boolean NOT NULL DEFAULT true,
    idempotency_key text COLLATE "C",
    request_hash char(64),
    created_at text DEFAULT ov_now(),
    updated_at text DEFAULT ov_now(),
    deleted_at text
);
CREATE UNIQUE INDEX IF NOT EXISTS media_sounds_idempotency ON media_sounds (app_id, owner_subject, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS media_sound_versions (
    sound_id text COLLATE "C" NOT NULL,
    version int NOT NULL,
    body jsonb NOT NULL,
    body_hash char(64) NOT NULL,
    created_by text NOT NULL,
    created_at text DEFAULT ov_now(),
    PRIMARY KEY (sound_id, version)
);

CREATE TABLE IF NOT EXISTS media_sound_inputs (
    sound_id text COLLATE "C" NOT NULL,
    version int NOT NULL,
    object_id text COLLATE "C" NOT NULL,
    source_owner_subject text COLLATE "C",
    from_ms bigint NOT NULL,
    to_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS media_sound_inputs_object ON media_sound_inputs (object_id);
CREATE INDEX IF NOT EXISTS media_sound_inputs_owner ON media_sound_inputs (source_owner_subject);

CREATE TABLE IF NOT EXISTS media_sound_renders (
    app_id text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C" NOT NULL,
    render_key char(64) NOT NULL,
    format text NOT NULL,
    object_id text COLLATE "C",
    job_id text COLLATE "C",
    duration_ms bigint,
    cuts jsonb NOT NULL DEFAULT '[]',
    created_at text DEFAULT ov_now(),
    last_read_at text,
    PRIMARY KEY (app_id, owner_subject, render_key, format)
);

CREATE OR REPLACE FUNCTION trg_media_sounds_follow_sources() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.lifecycle_status = 'deleted' AND OLD.lifecycle_status IS DISTINCT FROM 'deleted' THEN
        UPDATE media_sounds s SET status = 'deleted', deleted_by = 'source', deleted_at = COALESCE(NEW.deleted_at, ov_now()), updated_at = ov_now()
         WHERE s.status = 'active' AND EXISTS (SELECT 1 FROM media_sound_inputs i
                                              WHERE i.sound_id = s.id AND i.version = s.head_version AND i.object_id = NEW.id);
    ELSIF OLD.lifecycle_status = 'deleted' AND NEW.lifecycle_status = 'ready' THEN
        UPDATE media_sounds s SET status = 'active', deleted_by = NULL, deleted_at = NULL, updated_at = ov_now()
         WHERE s.status = 'deleted' AND s.deleted_by = 'source'
           AND EXISTS (SELECT 1 FROM media_sound_inputs i WHERE i.sound_id = s.id AND i.version = s.head_version AND i.object_id = NEW.id)
           AND NOT EXISTS (SELECT 1 FROM media_sound_inputs i JOIN media_objects o ON o.id = i.object_id
                            WHERE i.sound_id = s.id AND i.version = s.head_version AND o.lifecycle_status != 'ready');
    END IF;
    IF NEW.visibility IS DISTINCT FROM OLD.visibility AND NEW.visibility IN ('private', 'unlisted') THEN
        UPDATE media_sounds s SET visibility = NEW.visibility, updated_at = ov_now()
         WHERE (s.visibility = 'public' OR NEW.visibility = 'private') AND s.visibility != NEW.visibility
           AND EXISTS (SELECT 1 FROM media_sound_inputs i WHERE i.sound_id = s.id AND i.object_id = NEW.id);
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_media_sounds_follow_sources ON media_objects;
CREATE TRIGGER trg_media_sounds_follow_sources AFTER UPDATE OF lifecycle_status, visibility ON media_objects
    FOR EACH ROW EXECUTE FUNCTION trg_media_sounds_follow_sources();
