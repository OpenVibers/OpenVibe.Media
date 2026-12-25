-- phase: expand
-- Sounds (docs/sounds.md): one row per encode a maker started, the ledger the day's rendering allowance is summed
-- from. A render cache row (media_sound_renders) is rewritten when the same edit is encoded again, so it cannot count
-- them; this keeps every one. Erased with the maker's account (server/account-data.js).
CREATE TABLE IF NOT EXISTS media_sound_encodes (
    job_id text COLLATE "C" PRIMARY KEY,
    app_id text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C" NOT NULL,
    render_key char(64) NOT NULL,
    format text NOT NULL,
    duration_ms bigint NOT NULL,
    created_at text DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS media_sound_encodes_owner_day ON media_sound_encodes (app_id, owner_subject, created_at);
