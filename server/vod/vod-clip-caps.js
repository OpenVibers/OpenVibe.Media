'use strict';
/**
 * OpenVibe.Media: a VOD made less visible takes the clips cut from it along (found from OpenVibe.Live, 12-28).
 *
 * A new clip is never more visible than its VOD (clips-routes.js, capVisibility). Until now only clips cut in recording
 * time followed a later change (recording-clip-caps.js, through recordings.syncPart). So when an owner made a VOD of one
 * part private after viewers had clipped it, its clips stayed public and kept playing that footage. That covers Live's
 * agent-stream narrowing, its unpublish and its bulk actions alike. This lowers every clip whose vod_id is the VOD to
 * the VOD's visibility as stored now: the clip's row, its object (with media.object.visibility_changed) and, given
 * `syncAudience` (sharing.js), its share row. It only lowers: a VOD made public again leaves its clips as they are, and
 * their owners can open them again on purpose.
 *
 * Inside the caller's transaction: the VOD's row is locked first and read again, so two changes at once are applied one
 * after the other and a late call never lowers a clip under a choice the VOD no longer has. The lowered clips are in
 * line in Search once that commits (search-documents.syncNow). Returns the lowered clips as [{ id, from, to }].
 */
const db = require('../db/database');
const { SHOWN } = require('./recording-clip-caps');
const KEY = 'clips.vod_caps_swept';

async function capInTx(vodId, { syncAudience = null } = {}) {
    const { capVisibility, sourceVisibility } = require('./clips-routes');
    const vod = await db.get('SELECT id, app_id, visibility, is_public FROM vods WHERE id = ? FOR UPDATE', [Number(vodId)]);
    if (!vod) return [];
    const allowed = sourceVisibility(vod);
    if (allowed === 'public') return [];
    const clips = await db.all(`SELECT id, visibility, is_public FROM clips WHERE vod_id = ? AND app_id = ? AND ${SHOWN} <> 'private'
        ORDER BY id FOR UPDATE`, [vod.id, vod.app_id]);
    const lowered = [];
    for (const clip of clips) {
        const from = sourceVisibility(clip);
        const to = capVisibility(from, allowed);
        if (to === from) continue;
        await db.setClipVisibility(clip.id, to);   // the row and its object
        if (syncAudience) await syncAudience('clip', clip.id, to);
        lowered.push({ id: clip.id, from, to });
    }
    // The lowered clips are in line in Search once this commits (search-documents.js), as the clips a recording lowers
    // (recordings.syncPart): a clip made private or unlisted leaves it then, not at the next 10-minute sync.
    if (lowered.length) {
        const ids = lowered.map((c) => c.id);
        db.getDb().afterCommit(async () => await require('../public/search-documents').syncNow('clip', ids));
    }
    return lowered;
}

// Reconcile clips created before this rule was introduced, once. The candidate read is only a hint:
// capInTx checks the current source again, uses the existing visibility rule and never raises a clip.
async function sweep({ sharing = null, log = console } = {}) {
    if (await db.getSetting(KEY)) return { skipped: true, checked: 0, capped: 0, failed: 0 };
    const rows = await db.all(`SELECT DISTINCT vod_id AS id FROM clips WHERE vod_id IS NOT NULL AND ${SHOWN} <> 'private'
        AND EXISTS (SELECT 1 FROM vods WHERE vods.id = clips.vod_id AND vods.app_id = clips.app_id AND ${SHOWN} <> 'public')
        ORDER BY vod_id`);
    const raw = db.getDb(), events = require('../events');
    const syncAudience = sharing ? sharing.syncAudience : (kind, id, vis) => require('../sharing').syncShareAudience(raw, kind, id, vis);
    let capped = 0, failed = 0;
    for (const { id } of rows) {
        let done;
        try {
            done = await raw.tx(async () => {
                const lowered = await capInTx(id, { syncAudience });
                if (lowered.length) await events.recordObjectChanges();
                return lowered;
            });
        } catch (err) {
            failed++;
            log.warn('[Clips] VOD clip reconciliation failed (tried again at the next boot):', err.message);
            continue;
        }
        if (!done.length) continue;
        capped += done.length;
        events.kick();
        for (const clip of done) {
            if (clip.to !== 'private') continue;
            await require('../thumbnails/private-pictures').rename('clip', clip.id)
                .catch((err) => log.warn('[Clips] reconciled clip pictures not renamed:', err.message));
        }
    }
    if (!failed) await db.setSetting(KEY, new Date().toISOString());
    return { skipped: false, checked: rows.length, capped, failed };
}

module.exports = { capInTx, sweep };
