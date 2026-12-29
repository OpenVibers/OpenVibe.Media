-- phase: expand
-- A recording whose bytes the health repair is replacing where they lie (a remux put back over the same key). Set in
-- the transaction that clears its audio-only fact, before the bytes move; cleared after them, or by the next health
-- pass when that last write could not be made. While it is set no audio-only proof of its bytes commits, so a proof of
-- the old revision cannot outlive the replacement and a proof of the new one is never undone by it.
ALTER TABLE vods ADD COLUMN IF NOT EXISTS bytes_replacing_since text COLLATE "C";
