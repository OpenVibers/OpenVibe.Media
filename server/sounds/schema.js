/**
 * OpenVibe.Media — is the sounds schema in this database (docs/sounds.md)?
 *
 * A serving process ran every migration at boot (db/database.js openDb), so it has media_sounds (0055) and
 * media_objects.render_of_sound (0058). A restore drill (MEDIA_DRILL) opens a restored copy as it is, without
 * migrations: a backup taken before 0055 has neither, and the generic object, job and S3 reads that keep a sound's
 * renders and render jobs from other people must still answer there instead of failing on a missing table or column.
 * The drill's copy never changes under it (it writes nothing), so its answer is kept. A failed lookup throws: it is
 * never read as "no sounds here".
 *
 * Without the column a render is known by the marks the render job left, as migration 0058 reads them: a sound.render
 * variant naming it, a derived_from link it wrote (method sound.render), or a render cache row naming it. Never by its
 * metadata, which is the uploader's: an ordinary asset whose metadata names a render_key is no render, and a copy from
 * before sounds has no render at all.
 */
'use strict';

const db = require('../db/database');

const FULL = Object.freeze({ soundsTable: true, renderColumn: true, renderIds: null });
let known = null;

/** The marks of a render on a media_objects row `ref` (its id column), as SQL true for one; `cache`: media_sound_renders exists. */
function marksSql(ref, cache) {
    return `(EXISTS (SELECT 1 FROM media_variants sv WHERE sv.derived_object_id = ${ref} AND sv.recipe LIKE 'sound.render@1:%')
        OR EXISTS (SELECT 1 FROM media_relationships sr WHERE sr.from_object_id = ${ref} AND sr.relation = 'derived_from'
                    AND position('"method":"sound.render"' in COALESCE(sr.metadata, '')) > 0)${cache ? `
        OR EXISTS (SELECT 1 FROM media_sound_renders sc WHERE sc.object_id = ${ref})` : ''})`;
}

/**
 * → { soundsTable, renderColumn, renderIds }. renderIds (a drill's copy without the column only): the ids of every
 * render there, by its marks, so derive.isSoundRender knows one without the column.
 */
async function schema() {
    if (!require('../drill').enabled) return FULL;
    if (known) return known;
    const rows = await db.all(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()
        AND ((table_name = 'media_objects' AND column_name = 'render_of_sound') OR (table_name = 'media_sounds' AND column_name = 'id')
          OR (table_name = 'media_sound_renders' AND column_name = 'object_id'))`);
    const soundsTable = rows.some((r) => r.table_name === 'media_sounds');
    const renderColumn = rows.some((r) => r.table_name === 'media_objects');
    const cache = rows.some((r) => r.table_name === 'media_sound_renders');
    const renderIds = renderColumn ? null
        : new Set((await db.all(`SELECT o.id FROM media_objects o WHERE o.kind = 'asset' AND ${marksSql('o.id', cache)}`)).map((r) => r.id));
    known = Object.freeze({ soundsTable, renderColumn, cache, renderIds });
    return known;
}

/** The answer schema() gave, when it was asked (FULL outside a drill), else null: for a reader that cannot wait. */
function peek() {
    return require('../drill').enabled ? known : FULL;
}

/** SQL true for a media_objects row `r` (its alias) that is a sound's render. */
function isRenderSql(s, r) {
    return s.renderColumn ? `${r}.render_of_sound IS NOT NULL` : `(${r}.kind = 'asset' AND ${marksSql(`${r}.id`, s.cache)})`;
}

/**
 * SQL true for a media_objects row (`alias`; the table itself without one) that is no sound's render, nor a job's copy
 * of one: a remux (its MP4, GET …/download?format=mp4, also one the previous release made and a hold keeps after its
 * sound was taken back), a split part or a waveform. adopt() (jobs/derive.js) writes such a copy with a derived_from
 * link to the render and no render_of_sound of its own, and it is the render's audio: handed out only where
 * renderLineage asks its sources again (sounds/routes.js), never by namespace alone (an S3 key, a list). The links are
 * followed as renderLineage follows a copy, at most 8 hops. Without the render_of_sound column a render is known by its
 * marks (marksSql), never by the uploader's metadata.
 */
function notRenderSql(s, alias = '') {
    const o = alias || 'media_objects';
    return `NOT (${isRenderSql(s, o)}
        OR EXISTS (WITH RECURSIVE up(id, hop) AS (
                SELECT ur.to_object_id, 1 FROM media_relationships ur WHERE ur.from_object_id = ${o}.id AND ur.relation = 'derived_from'
                UNION SELECT ur.to_object_id, up.hop + 1 FROM up JOIN media_relationships ur ON ur.from_object_id = up.id AND ur.relation = 'derived_from'
                 WHERE up.hop < 8)
            SELECT 1 FROM up JOIN media_objects ua ON ua.id = up.id WHERE ${isRenderSql(s, 'ua')}))`;
}

/** Tests: forget the drill's kept answer. */
function forget() { known = null; }

module.exports = { schema, peek, notRenderSql, forget };
