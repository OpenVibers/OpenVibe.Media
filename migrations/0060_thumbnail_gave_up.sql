-- phase: expand
-- The source a VOD's or clip's picture job gave up on (server/jobs/thumbnail.js): its fingerprint (the file's identity
-- on disk, or the stored object's provider ETag and size) once ffmpeg drew no frame from those same bytes three times.
-- The give-up was only counted from the last week's failed jobs, so after a week, or once old jobs were pruned, the
-- same file was tried three more times. While the source still has this fingerprint no job is queued for it; a
-- replaced or healed source has another and is tried again. NULL: never given up (every row made before this).
ALTER TABLE vods ADD COLUMN IF NOT EXISTS thumbnail_gave_up text;
ALTER TABLE clips ADD COLUMN IF NOT EXISTS thumbnail_gave_up text;
