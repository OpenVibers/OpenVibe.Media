-- phase: expand
-- One durable receipt per committed image turn (manual or model), written in the same transaction as the
-- object update and its committed generation location. It survives later turns, metadata edits and true
-- rollbacks, so a lost transaction acknowledgement can be verified and retried idempotently by operation id.
CREATE TABLE IF NOT EXISTS media_image_turn_receipts (
    operation_id text COLLATE "C" PRIMARY KEY,
    object_id    text COLLATE "C" NOT NULL,
    actor        text COLLATE "C" NOT NULL,
    degrees      integer NOT NULL,
    rotation     integer NOT NULL,
    content_hash text COLLATE "C" NOT NULL,
    size_bytes   bigint NOT NULL,
    old_key      text COLLATE "C",
    new_key      text COLLATE "C" NOT NULL,
    audit_at     text COLLATE "C" NOT NULL,
    created_at   text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS media_image_turn_receipts_object ON media_image_turn_receipts (object_id, created_at);
