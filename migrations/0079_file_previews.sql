-- phase: expand
-- What is in a file (file-view@1, openvibe-shared/files), read once and kept by (object, reader number): a med_ object
-- or an att_ attachment. `source` is what the bytes were when they were read (their hash, or size and time), so new
-- bytes are read again; a newer reader in openvibe-shared reads every old one again by itself, the old model shown
-- meanwhile (server/previews/service.js). The model keeps its findings; only the file's owner is ever shown them.
-- An attachment belongs to no tenant: its app_id is 'attachments'.
CREATE TABLE IF NOT EXISTS media_file_previews (
    object_id text COLLATE "C" NOT NULL,
    reader integer NOT NULL,
    app_id text COLLATE "C" NOT NULL,
    source text COLLATE "C" NOT NULL,
    model text NOT NULL,
    made_at text COLLATE "C" NOT NULL DEFAULT ov_now_iso(),
    PRIMARY KEY (object_id, reader)
);
CREATE INDEX IF NOT EXISTS idx_media_file_previews_app ON media_file_previews(app_id, object_id);
