-- phase: expand
-- The checksum returned by the store for the validated upload. Multipart SHA-256 is
-- composite and cannot be compared directly with media_objects.content_hash.
ALTER TABLE media_locations ADD COLUMN provider_checksum text COLLATE "C";
