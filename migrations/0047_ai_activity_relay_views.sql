-- phase: expand
-- The SDK settles an entire claimed batch together. Isolate activity rows, which need
-- their own last-moment eligibility and retry, without moving any outbox data.
CREATE VIEW media_normal_event_outbox AS
    SELECT * FROM event_outbox WHERE envelope->>'event_type' IS DISTINCT FROM 'ai.activity'
    WITH LOCAL CHECK OPTION;
CREATE VIEW media_activity_event_outbox AS
    SELECT * FROM event_outbox WHERE envelope->>'event_type' = 'ai.activity'
    WITH LOCAL CHECK OPTION;
