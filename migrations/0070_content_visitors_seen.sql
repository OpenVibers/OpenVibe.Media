-- phase: expand
-- Who has ever been counted in an item's unique_views ("distinct visitors, ever"), as a keyed hash of the visitor and
-- the item (never a user id or an address, and no time). content_visits keeps the cooldown and is pruned after 30
-- days; this table is not, so a visitor who comes back after longer is not counted as new again.
CREATE TABLE content_visitors_seen (
    content_type text COLLATE "C" NOT NULL,
    content_id bigint NOT NULL,
    visitor_key text COLLATE "C" NOT NULL,
    PRIMARY KEY (content_type, content_id, visitor_key)
);
