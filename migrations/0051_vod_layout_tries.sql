-- phase: expand
-- A rebuild for seeking (the health job's layout sweep, server/vod/health-job.js) that did not check out, remembered on
-- the row for the file version it was tried on (its size): 12-23, recordings 7263 and 7260 were fetched from B2 and
-- rebuilt five times that day, 6436 four, each with the same result, because the outcome lived in memory and every
-- restart forgot it. After two tries of one version the recording is left as it is and listed on /me/ops for a person.
-- Rows made before this have no tries (NULL): they are asked like any other.
ALTER TABLE vods ADD COLUMN IF NOT EXISTS layout_tries integer;
ALTER TABLE vods ADD COLUMN IF NOT EXISTS layout_tried_size bigint;
ALTER TABLE vods ADD COLUMN IF NOT EXISTS layout_error text;
