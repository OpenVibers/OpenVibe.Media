'use strict';
/**
 * OpenVibe.Media — clips cut in recording time before #890 (audit 12-24): one sweep at boot.
 *
 * Until #890 a clip cut with recording_time=1 over a multi-part recording was saved public whenever no visibility was
 * asked, however private the recording was, and its playlist and segments then played that window of it. A new clip
 * is capped at create now (clips-routes.js, _createRecordingClip); this brings the clips saved before down the same
 * way: each clip in recording time that is more visible than its recording (its first part, the recording's own
 * object and every other part, a missing one counting as private) gets the lowest of them, as an owner's PUT would
 * set it: the row, its object (with media.object.visibility_changed) and its share row in one transaction, then, made
 * private, its pictures get new names (thumbnails/private-pictures.js).
 *
 * One time: once a sweep has failed on no clip, media_settings remembers it and later boots skip it, so a clip its
 * owner opens again on purpose stays open. A clip whose change failed (or a list that could not be read) leaves the
 * mark unset, and the next boot tries again; a clip already capped is not chosen twice.
 */
const db = require('../db/database');

const KEY = 'clips.recording_caps_swept';
const SHOWN = "COALESCE(NULLIF(visibility, ''), CASE WHEN is_public = 1 THEN 'public' ELSE 'private' END)";

/**
 * Lower one clip in recording time to what its recording allows, inside the caller's transaction: the recording locked
 * first (as recordings.syncPart does), then the clip. Never raises a clip. Returns { id, from, to } when it was lowered.
 * The boot sweep (capOne) and every later change to who may see a recording (recordings.syncPart) ask this.
 */
async function capInTx(id, { syncAudience = null } = {}) {
    const { capVisibility, sourceVisibility } = require('./clips-routes');
    const named = await db.get('SELECT recording_object_id FROM clips WHERE id = ?', [id]);
    if (!named || !named.recording_object_id) return null;
    await db.get('SELECT object_id FROM media_recordings WHERE object_id = ? FOR UPDATE', [named.recording_object_id]);
    const clip = await db.get('SELECT id, app_id, vod_id, recording_object_id, visibility, is_public FROM clips WHERE id = ? FOR UPDATE', [id]);
    if (!clip || !clip.recording_object_id) return null;
    const first = await db.get('SELECT visibility, is_public FROM vods WHERE id = ? AND app_id = ?', [clip.vod_id, clip.app_id]);
    const from = sourceVisibility(clip);
    // The recording's object and every part: one made private before #886 left the first part public.
    const to = capVisibility(capVisibility(from, sourceVisibility(first)), await require('./recordings').visibilityOf(clip.recording_object_id));
    if (to === from) return null;
    await db.setClipVisibility(clip.id, to);   // the row and its object
    if (syncAudience) await syncAudience('clip', clip.id, to);
    return { id: clip.id, from, to };
}

/** One clip, checked again under the recording's lock and its own, in its own transaction. */
async function capOne(id, { sharing = null } = {}) {
    const events = require('../events');
    const out = await db.getDb().tx(async () => {
        const done = await capInTx(id, { syncAudience: sharing ? sharing.syncAudience : null });
        if (done) await events.recordObjectChanges();
        return done;
    });
    if (out) events.kick();
    return out;
}

async function sweep({ sharing = null, log = console } = {}) {
    if (await db.getSetting(KEY)) return { skipped: true, checked: 0, capped: 0, failed: 0 };
    const rows = await db.all(`SELECT id FROM clips WHERE recording_object_id IS NOT NULL AND ${SHOWN} <> 'private' ORDER BY id`);
    let capped = 0, failed = 0;
    for (const { id } of rows) {
        let done;
        try { done = await capOne(id, { sharing }); } catch (err) {
            failed++;
            log.warn(`[Clips] recording clip ${id} not capped (tried again at the next boot):`, err.message);
            continue;
        }
        if (!done) continue;
        capped++;
        if (done.to === 'private') {
            await require('../thumbnails/private-pictures').rename('clip', done.id).catch((err) => log.warn(`[Clips] clip ${done.id} pictures not renamed:`, err.message));
        }
    }
    if (!failed) await db.setSetting(KEY, new Date().toISOString());
    return { skipped: false, checked: rows.length, capped, failed };
}

module.exports = { KEY, SHOWN, sweep, capOne, capInTx };
