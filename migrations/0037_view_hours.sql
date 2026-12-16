-- phase: expand
-- Views by hour (Task D, 12-16 15:05; the owner's views plan, item b): content_view_hours keeps each item's real views
-- and engagements in each UTC hour (YYYY-MM-DDTHH), written in the same transaction as content_view_days. Real views
-- only: impressions, previews, opens, public counts and bots never enter it. Rows older than 14 days are pruned with
-- the bot days. The aggregate's by_hour=1 reads the last 48 hours; no identifier is stored here.
CREATE TABLE content_view_hours (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    hour text COLLATE "C" NOT NULL,
    creator_subject text COLLATE "C",
    views bigint NOT NULL DEFAULT 0,
    engaged bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (service, kind, item_id, hour)
);
CREATE INDEX idx_content_view_hours_hour ON content_view_hours(hour);
CREATE INDEX idx_content_view_hours_creator ON content_view_hours(creator_subject, hour);
