-- phase: expand
-- Named crawlers (views plan step 6, 12-16: "ChatGPT looked at your clip 4 times"). recordBot already counts a bot's
-- view once per bot and item per hour into the item's totals (bot_views); content_view_bot_days keeps the same count
-- per day under the crawler's name (botName: its user agent's bot word, at most 40 characters), so a creator or an
-- admin can see which crawlers looked. Only real answers (the creator, an admin, a service) carry it. Rows older than
-- 120 days are pruned (aggregate reads at most 90).
CREATE TABLE content_view_bot_days (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    day text COLLATE "C" NOT NULL,
    agent text COLLATE "C" NOT NULL CHECK (char_length(agent) BETWEEN 1 AND 40),
    creator_subject text COLLATE "C",
    views bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (service, kind, item_id, day, agent)
);
CREATE INDEX content_view_bot_days_creator_day ON content_view_bot_days (creator_subject, day);
CREATE INDEX content_view_bot_days_day ON content_view_bot_days (day);
