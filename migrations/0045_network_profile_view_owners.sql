-- phase: expand
-- Correct historical network:profile view attribution for rows already keyed by the immutable Network subject:
-- the item key is the trusted creator. Legacy handle-keyed rows are left untouched (a reused handle is never
-- reassigned to today's owner). These are the five rollups used by counts, retention and Report.
UPDATE content_view_counts SET creator_subject = item_id
 WHERE service = 'network' AND kind = 'profile' AND item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND creator_subject IS DISTINCT FROM item_id;
UPDATE content_view_days SET creator_subject = item_id
 WHERE service = 'network' AND kind = 'profile' AND item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND creator_subject IS DISTINCT FROM item_id;
UPDATE content_view_site_days SET creator_subject = item_id
 WHERE service = 'network' AND kind = 'profile' AND item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND creator_subject IS DISTINCT FROM item_id;
UPDATE content_view_hours SET creator_subject = item_id
 WHERE service = 'network' AND kind = 'profile' AND item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND creator_subject IS DISTINCT FROM item_id;
UPDATE content_view_bot_days SET creator_subject = item_id
 WHERE service = 'network' AND kind = 'profile' AND item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND creator_subject IS DISTINCT FROM item_id;
