/**
 * OpenVibe.Media — is the sounds schema in this database (docs/sounds.md)?
 *
 * A serving process ran every migration at boot (db/database.js openDb), so it has media_sounds (0055) and
 * media_objects.render_of_sound (0056). A restore drill (MEDIA_DRILL) opens a restored copy as it is, without
 * migrations: a backup taken before 0055 has neither, and the generic object, job and S3 reads that keep a sound's
 * renders and render jobs from other people must still answer there instead of failing on a missing table or column.
 * The drill's copy never changes under it (it writes nothing), so its answer is kept. A failed lookup throws: it is
 * never read as "no sounds here".
 */
'use strict';

const db = require('../db/database');

const FULL = Object.freeze({ soundsTable: true, renderColumn: true });
let known = null;

/** → { soundsTable, renderColumn }. */
async function schema() {
    if (!require('../drill').enabled) return FULL;
    if (known) return known;
    const rows = await db.all(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()
        AND ((table_name = 'media_objects' AND column_name = 'render_of_sound') OR (table_name = 'media_sounds' AND column_name = 'id'))`);
    known = Object.freeze({
        soundsTable: rows.some((r) => r.table_name === 'media_sounds'),
        renderColumn: rows.some((r) => r.table_name === 'media_objects'),
    });
    return known;
}

/**
 * SQL true for a media_objects row (`alias`) that is no sound's render. Without the render_of_sound column a render is
 * known by its metadata (a render_key, as derive.isSoundRender reads it; any mention of one counts, so none slips
 * through): a copy from before 0055 has none, one between 0055 and 0056 may.
 */
function notRenderSql(s, alias = '') {
    const a = alias ? `${alias}.` : '';
    if (s.renderColumn) return `${a}render_of_sound IS NULL`;
    return `NOT (${a}kind = 'asset' AND position('"render_key"' in COALESCE(${a}metadata, '')) > 0)`;
}

/** Tests: forget the drill's kept answer. */
function forget() { known = null; }

module.exports = { schema, notRenderSql, forget };
