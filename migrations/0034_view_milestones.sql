-- phase: expand
-- View milestones (Task 9, 12-16): a creator hears when one of their items passes 10, 100, 1,000 or 10,000 real people.
-- One row per item and milestone, ever (the primary key is the insert-once guard): when a new person makes
-- content_view_counts.people reach a threshold, server/views/unified.js recordOne inserts the row and queues
-- views.milestone@1 in the same transaction. Only items with a creator get a row; no viewer is named.
CREATE TABLE content_view_milestones (
    service text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    milestone integer NOT NULL,
    PRIMARY KEY (service, kind, item_id, milestone)
);
