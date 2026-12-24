-- phase: expand
-- Which objects are a sound's renders (docs/sounds.md): the sound a render belongs to, written only by the render job
-- (server/jobs/sound-render.js). Metadata is the uploader's, so an ordinary upload whose metadata named a sound_id and a
-- render_key was taken for a render and refused to its own owner; the column cannot be written through any API.
ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS render_of_sound text COLLATE "C";

-- Renders made before this column (a database that ran 0055 alone). A render is known by any of the marks the render job
-- left: a sound.render variant naming it, a derived_from link the job wrote (method sound.render), or a render cache row
-- naming it. The variant alone is not enough: before renders were named by their own id, a second maker's identical edit
-- overwrote the source's variant, and the first render kept only its links. One without a sound id in its metadata is
-- still marked (and so refused until a sound of that id exists), never served as an ordinary object.
UPDATE media_objects o SET render_of_sound = COALESCE(NULLIF(COALESCE(NULLIF(o.metadata, ''), '{}')::jsonb ->> 'sound_id', ''), 'snd_unknown')
 WHERE o.render_of_sound IS NULL
   AND (EXISTS (SELECT 1 FROM media_variants v WHERE v.derived_object_id = o.id AND v.recipe LIKE 'sound.render@1:%')
     OR EXISTS (SELECT 1 FROM media_relationships r WHERE r.from_object_id = o.id AND r.relation = 'derived_from'
                 AND position('"method":"sound.render"' in r.metadata) > 0)
     OR EXISTS (SELECT 1 FROM media_sound_renders c WHERE c.object_id = o.id));

-- Each render's variant on every source it was rendered from, named by the render's own id as the job names it now, where
-- an overwrite took it: migration 0013's trigger deletes a derivative only through its variants.
INSERT INTO media_variants (object_id, variant_name, derived_object_id, recipe)
SELECT r.to_object_id,
       'snd-' || o.id || '-' || COALESCE(substring(COALESCE(NULLIF(o.metadata, ''), '{}')::jsonb ->> 'filename' from '[.]([a-z0-9]+)$'), 'audio'),
       o.id, 'sound.render@1:' || COALESCE(COALESCE(NULLIF(o.metadata, ''), '{}')::jsonb ->> 'render_key', '')
  FROM media_objects o JOIN media_relationships r ON r.from_object_id = o.id AND r.relation = 'derived_from'
 WHERE o.render_of_sound IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM media_variants v WHERE v.object_id = r.to_object_id AND v.derived_object_id = o.id)
ON CONFLICT (object_id, variant_name) DO NOTHING;

-- The renders whose source was deleted while their variant was gone: deleted now, as 0013's trigger would have.
UPDATE media_objects d SET lifecycle_status = 'deleted', deleted_at = COALESCE(d.deleted_at, p.deleted_at, ov_now()), updated_at = ov_now()
  FROM media_relationships r JOIN media_objects p ON p.id = r.to_object_id
 WHERE d.render_of_sound IS NOT NULL AND r.from_object_id = d.id AND r.relation = 'derived_from'
   AND p.lifecycle_status = 'deleted' AND d.lifecycle_status != 'deleted';
