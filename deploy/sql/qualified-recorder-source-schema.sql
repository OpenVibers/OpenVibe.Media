-- D17 dark schema provisioning only. Not invoked by Media startup, jobs
-- or the migration runner. After 0042 on the actual Media public schema:
-- separately review the owner role, source issuer, runtime and erasure
-- privileges. This does not grant any role access or enable intake.
BEGIN;
CREATE SCHEMA media_recorder_private;
REVOKE ALL ON SCHEMA media_recorder_private FROM PUBLIC;

CREATE TABLE media_recorder_private.sources (
    source_id text COLLATE "C" PRIMARY KEY CHECK (source_id ~ '^src_[0-9a-f]{32}$'),
    object_id text COLLATE "C" NOT NULL REFERENCES public.media_objects(id) ON DELETE RESTRICT,
    owner_subject text COLLATE "C" NOT NULL CHECK (owner_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'),
    live_stream_id bigint NOT NULL CHECK (live_stream_id BETWEEN 1 AND 9007199254740991),
    source_key text COLLATE "C" NOT NULL,
    canonical_visibility text NOT NULL CHECK (canonical_visibility IN ('private','unlisted','public')),
    retired boolean NOT NULL DEFAULT FALSE,
    claimed_at timestamptz,
    generation bigint CHECK (generation BETWEEN 1 AND 9007199254740991),
    CHECK ((claimed_at IS NULL) = (generation IS NULL))
);
REVOKE ALL ON TABLE media_recorder_private.sources FROM PUBLIC;

-- Keep successful dedicated issuance/consumption out of the legacy
-- schema as well. Ordinary VOD receipt privileges cannot mint this proof.
CREATE TABLE media_recorder_private.reservations (
    reservation_digest text PRIMARY KEY CHECK (reservation_digest ~ '^[0-9a-f]{64}$'),
    source_id text COLLATE "C" NOT NULL REFERENCES media_recorder_private.sources(source_id) ON DELETE RESTRICT,
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
    consumed_at timestamptz CHECK (isfinite(consumed_at) AND consumed_at < expires_at)
);
REVOKE ALL ON TABLE media_recorder_private.reservations FROM PUBLIC;

ALTER TABLE public.media_broadcast_parts
    ADD CONSTRAINT media_broadcast_parts_dedicated_source_fkey
    FOREIGN KEY (dedicated_source_id) REFERENCES media_recorder_private.sources(source_id) ON DELETE RESTRICT;
COMMIT;
