-- phase: expand
-- Count and list only ready non-virtual objects; cover the columns used by
-- the anti-join without reading each object's (often wide) metadata row.
CREATE INDEX idx_media_objects_no_good_copy ON media_objects (app_id, id) INCLUDE (content_hash)
    WHERE lifecycle_status = 'ready'
      AND NOT ((CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.virtual') END) IS NOT NULL);

-- Only present and pending locations can be good; cover checksum agreement.
CREATE INDEX idx_media_locations_good_copy ON media_locations (object_id) INCLUDE (checksum)
    WHERE state IN ('present', 'pending');
