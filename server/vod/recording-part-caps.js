'use strict';
/**
 * OpenVibe.Media — parts that joined a recording before #1021 (docs/recordings.md): one sweep at boot.
 *
 * Until #1021 a part that joined a recording (recordings.setParts, Live's timeline) kept the public visibility it was
 * created with, even when the owner had already made the recording Private, Unlisted or Specific people, so its own
 * /v/<id> played to anyone. A part joins at the recording's visibility now; this brings the parts that joined before
 * down the same way: each part more visible than its recording's object (the visibility syncPart gives the object on
 * every change) gets the object's: its row, its object (with media.object.visibility_changed) and its share row, in
 * one transaction under the recording's lock, then, made private, its pictures get new names
 * (thumbnails/private-pictures.js). Never raised, and never below the object: a part made private alone before #886
 * keeps its choice and leaves the other parts as they are.
 *
 * One time: once a sweep has failed on no recording, media_settings remembers it and later boots skip it. A recording
 * whose change failed (or a list that could not be read) leaves the mark unset, and the next boot tries again.
 */
const db = require('../db/database');

const KEY = 'recordings.part_caps_swept';
const RANK = { private: 0, unlisted: 1, public: 2 };
/** A row's visibility as its readers see it (recordings.js shownOf): one of the three words, else is_public's. */
const shownOf = (v) => (v && RANK[v.visibility] != null ? v.visibility : (v && Number(v.is_public) ? 'public' : 'private'));
const SHOWN_SQL = "CASE WHEN v.visibility IN ('public', 'unlisted', 'private') THEN v.visibility WHEN v.is_public = 1 THEN 'public' ELSE 'private' END";
const RANK_SQL = (e) => `CASE ${e} WHEN 'public' THEN 2 WHEN 'unlisted' THEN 1 ELSE 0 END`;

/**
 * One recording, read again under its lock (as recordings.syncPart takes it), then the parts' share rows and rows in
 * the share sheet's order (recordings.setParts). Returns the lowered parts ([{ id, to }]); [] when none, or when the
 * recording or its object is gone. A lowered part's own clips follow it (vod-clip-caps.js), answered after it as
 * { id, to, kind: 'clip' }.
 */
async function capRecording(objectId) {
    const events = require('../events');
    const raw = db.getDb();
    const lowered = await raw.tx(async () => {
        const rec = await db.get('SELECT object_id FROM media_recordings WHERE object_id = ? FOR UPDATE', [String(objectId)]);
        if (!rec) return [];
        const obj = await db.get("SELECT visibility FROM media_objects WHERE id = ? AND lifecycle_status <> 'deleted'", [String(objectId)]);
        if (!obj) return [];
        const to = RANK[obj.visibility] != null ? obj.visibility : 'private';
        const ids = (await db.all('SELECT vod_id FROM media_recording_parts WHERE recording_object_id = ?', [String(objectId)]))
            .map((p) => Number(p.vod_id)).sort((x, y) => x - y);
        if (!ids.length) return [];
        await db.all("SELECT resource_id FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ANY(?) ORDER BY resource_id FOR UPDATE",
            [ids.map(String)]);
        const rows = await db.all('SELECT id, visibility, is_public FROM vods WHERE id = ANY(?) ORDER BY id FOR UPDATE', [ids]);
        const out = [];
        for (const v of rows) {
            if (RANK[shownOf(v)] <= RANK[to]) continue;
            await require('../sharing').syncShareAudience(raw, 'vod', v.id, to);
            await db.setVodVisibility(v.id, to);   // the row and its object together
            out.push({ id: Number(v.id), to });
            // Its own clips follow it down, as a PUT of it would lower them (vod-clip-caps.js): row, object, share row.
            const syncAudience = async (kind, id, vis) => await require('../sharing').syncShareAudience(raw, kind, id, vis);
            for (const c of await require('./vod-clip-caps').capInTx(v.id, { syncAudience })) out.push({ id: c.id, to: c.to, kind: 'clip' });
        }
        if (out.length) await events.recordObjectChanges();
        return out;
    });
    if (lowered.length) events.kick();
    return lowered;
}

async function sweep({ log = console } = {}) {
    if (await db.getSetting(KEY)) return { skipped: true, checked: 0, capped: 0, failed: 0 };
    const recs = await db.all(`SELECT DISTINCT r.object_id FROM media_recordings r
        JOIN media_objects o ON o.id = r.object_id
        JOIN media_recording_parts p ON p.recording_object_id = r.object_id
        JOIN vods v ON v.id = p.vod_id
        WHERE o.lifecycle_status <> 'deleted' AND ${RANK_SQL(SHOWN_SQL)} > ${RANK_SQL('o.visibility')}
        ORDER BY r.object_id`);
    let capped = 0, failed = 0;
    for (const { object_id: id } of recs) {
        let done;
        try { done = await capRecording(id); } catch (err) {
            failed++;
            log.warn(`[Recordings] recording ${id}: parts not capped (tried again at the next boot):`, err.message);
            continue;
        }
        capped += done.filter((p) => !p.kind).length;
        for (const p of done) {
            if (p.to !== 'private') continue;
            await require('../thumbnails/private-pictures').rename(p.kind || 'vod', p.id).catch((err) => log.warn(`[Recordings] ${p.kind || 'part'} ${p.id} pictures not renamed:`, err.message));
        }
    }
    if (!failed) await db.setSetting(KEY, new Date().toISOString());
    return { skipped: false, checked: recs.length, capped, failed };
}

module.exports = { KEY, sweep, capRecording };
