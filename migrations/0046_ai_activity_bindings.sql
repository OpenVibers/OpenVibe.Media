-- phase: expand
-- Internal Media-only binding for queued ai.activity outbox rows: the event envelope is anonymous (service
-- actor/subject media, no object id), while this table lets the relay recheck that the picture is still
-- public and eligible before delivery. The object id never leaves Media through Events; rows are removed
-- after publish/skip, and the binding commits in the same transaction as the outbox row.
CREATE TABLE IF NOT EXISTS media_ai_activity_bindings (
    event_id   text COLLATE "C" PRIMARY KEY,
    object_id  text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
