-- phase: expand
-- Read counts a script kept on disk because it could not write them before it exited (server/placement/b2-reads.js
-- spool()): the service adds each file to media_b2_read_days and names it here in the same transaction, so a file
-- left behind by a crash between that commit and its removal is never added twice. Only the generated file name.
CREATE TABLE IF NOT EXISTS media_b2_read_spools (
    name       text COLLATE "C" PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);
