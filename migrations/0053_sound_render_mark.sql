-- phase: expand
-- Which objects are a sound's renders (docs/sounds.md): the sound a render belongs to, written only by the render job
-- (server/jobs/sound-render.js). Metadata is the uploader's, so an ordinary upload whose metadata named a sound_id and a
-- render_key was taken for a render and refused to its own owner; the column cannot be written through any API.
ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS render_of_sound text COLLATE "C";

-- Renders made before this column (a database that ran 0052 alone): every object a sound.render variant names. One
-- without a sound id in its metadata is still marked (and so refused until a sound of that id exists), never served
-- as an ordinary object.
UPDATE media_objects o SET render_of_sound = COALESCE(COALESCE(NULLIF(o.metadata, ''), '{}')::jsonb ->> 'sound_id', 'snd_unknown')
 WHERE o.render_of_sound IS NULL
   AND EXISTS (SELECT 1 FROM media_variants v WHERE v.derived_object_id = o.id AND v.recipe LIKE 'sound.render@1:%');
