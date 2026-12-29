'use strict';
// The latest job (any status) of each item a backfill looks at, in one read. The preview and thumbnail backfills ask
// it for every candidate of their window every few minutes, mostly about the same items (one that failed or was
// skipped stays a candidate until its retry is due). Asked one item at a time it was the database's busiest statement
// (11-18 to 12-28: 2.1 million reads, 22 ms each); now it is one read per window, and each item is one entry of
// idx_media_jobs_item_attempts (migration 0071), whose expressions these must keep matching exactly.
const db = require('../db/database');

/** → Map(String(id) → { status, error_code, result, created_at }) of the newest job of type `type` for each item
 *  `{ kind, id }`, newest by created_at then id (as the one-item read was); an item with no job is not in the map. */
async function latestAttempts(appId, type, kind, ids) {
    const out = new Map();
    const want = [...new Set((ids || []).map(String))];
    if (!want.length) return out;
    const rows = await db.all(`SELECT w.item_id, j.status, j.error_code, j.result, j.created_at
        FROM (VALUES ${want.map(() => '(?)').join(', ')}) AS w(item_id)
        CROSS JOIN LATERAL (SELECT status, error_code, result, created_at FROM media_jobs
            WHERE app_id = ? AND job_type = ? AND params::jsonb ->> 'kind' = ? AND params::jsonb ->> 'id' = w.item_id
            ORDER BY created_at DESC, id DESC LIMIT 1) j`, [...want, appId, type, kind]);
    for (const r of rows) out.set(String(r.item_id), { status: r.status, error_code: r.error_code, result: r.result, created_at: r.created_at });
    return out;
}

module.exports = { latestAttempts };
