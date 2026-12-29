-- phase: expand
-- One row per optional rendition an administrator has approved for one object (server/objects/rendition-grants.js).
-- No row means the rung is off for that object: no rendition.create job is queued or run for it and the master playlist
-- does not list it. The row keeps the estimate the administrator saw when approving; grant_id is new on every approval,
-- so a job refused after a withdrawal is not replayed for a later approval.
CREATE TABLE IF NOT EXISTS media_rendition_grants (
    app_id     text COLLATE "C" NOT NULL,
    object_id  text COLLATE "C" NOT NULL,
    rendition  text COLLATE "C" NOT NULL,
    grant_id   text COLLATE "C" NOT NULL,
    estimate   text COLLATE "C" NOT NULL,
    granted_by text COLLATE "C" NOT NULL,
    granted_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (object_id, rendition)
);
CREATE INDEX IF NOT EXISTS media_rendition_grants_app ON media_rendition_grants (app_id, granted_at);
