-- phase: expand
-- Views in Chat (12-16, the owner: lurkers and chatters): when a person last posted in a chat room
-- (content_view_actors.chat_ms) and the per-day chats counter on the three counter tables (distinct
-- actors who posted that day). Only added: the previous release reads nothing of it; an old actor row
-- has chat_ms NULL (never posted, as far as anyone knows) and old counters read 0 chats.
ALTER TABLE content_view_actors ADD COLUMN IF NOT EXISTS chat_ms bigint;
ALTER TABLE content_view_counts ADD COLUMN IF NOT EXISTS chats bigint NOT NULL DEFAULT 0;
ALTER TABLE content_view_days ADD COLUMN IF NOT EXISTS chats bigint NOT NULL DEFAULT 0;
ALTER TABLE content_view_site_days ADD COLUMN IF NOT EXISTS chats bigint NOT NULL DEFAULT 0;
